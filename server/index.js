import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { access, chmod, lchown, lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkForUpdate, readUpdateStatus, startPackageUpdate } from './updater.js';

const dataDir = path.resolve(process.env.BACKUP_MANAGER_DATA_DIR || path.join(os.homedir(), '.backup-manager'));
const statePath = path.join(dataDir, 'state.json');
const serverDirectory = path.dirname(fileURLToPath(import.meta.url));
const apiTokenPath = process.env.BACKUP_MANAGER_API_TOKEN_FILE;
const maxRequestBytes = 1024 * 1024;
const massDeletionThresholdPercent = 20;
const maxDeletionPreviewItems = 1000;
const machineUsageCacheTtlMs = 30_000;
const stateSchemaVersion = 2;
const requiredCifsOptions = ['iocharset=utf8', 'file_mode=0700', 'dir_mode=0700'];
const defaultExcludePatterns = [
  '.*',
  '/thinclient_drives/***',
  '*.desktop',
  '*.tmp',
  '*.tmp.*',
  '*.temp',
  '*.temp.*',
  '*.swp',
  '*.swo',
  '*.swx',
  '*.part',
  '*.partial',
  '*.crdownload',
  '*.download',
  '*~',
  '~$*',
  '.~lock.*',
  '#*#',
];
const runningJobs = new Set();
const activeProcesses = new Map();
const cancelledJobs = new Set();
const scheduledRuns = new Map();
const destinationLocks = new Set();
const pendingJobs = [];
let machineUsageCache = null;
let processingQueue = false;
let updateInstallStarting = false;

const defaultState = () => ({
  schemaVersion: stateSchemaVersion,
  jobs: [],
  logs: [],
  smbConfig: {
    server: '',
    share: '',
    username: '',
    password: '',
    domain: 'WORKGROUP',
    mountPoint: '/mnt/backup',
    connected: false,
  },
  settings: {
    compression: true,
    deleteExtra: false,
    verbose: false,
    inPlace: false,
    deleteDelay: false,
    excludeLargeFiles: false,
    maxFileSizeMB: 50,
    excludePatterns: [...defaultExcludePatterns],
    bandwidthLimit: 0,
    retries: 3,
    notifyEmail: '',
    notifyOnError: true,
    notifyOnSuccess: false,
    logRetention: 30,
    parallelJobs: 1,
  },
});

await mkdir(dataDir, { recursive: true, mode: 0o700 });
await chmod(dataDir, 0o700);

let stateNeedsMigration = false;

async function loadState() {
  try {
    const contents = await readFile(statePath, 'utf8');
    const saved = JSON.parse(contents);
    const defaults = defaultState();
    const loadedState = {
      ...defaults,
      ...saved,
      jobs: Array.isArray(saved.jobs) ? saved.jobs : [],
      logs: Array.isArray(saved.logs) ? saved.logs.slice(0, 1000) : [],
      smbConfig: { ...defaults.smbConfig, ...saved.smbConfig },
      settings: { ...defaults.settings, ...saved.settings },
    };
    const legacyArchiveEnabled = saved.settings?.createArchive === true;
    const legacyArchiveRetention = Number.isInteger(saved.settings?.archiveRetention) &&
      saved.settings.archiveRetention >= 1 && saved.settings.archiveRetention <= 100
      ? saved.settings.archiveRetention
      : 1;
    delete loadedState.settings.createArchive;
    delete loadedState.settings.archiveRetention;
    if ((saved.schemaVersion || 0) < stateSchemaVersion) {
      const patterns = Array.isArray(loadedState.settings.excludePatterns)
        ? loadedState.settings.excludePatterns
        : defaults.settings.excludePatterns;
      loadedState.settings.excludePatterns = [...new Set([...patterns, '*.desktop'])];
      const originalJobs = [...loadedState.jobs];
      for (const job of originalJobs) {
        job.mode ||= 'sync';
        if (legacyArchiveEnabled && job.mode === 'sync') {
          loadedState.jobs.push({
            id: randomUUID(),
            name: `${job.name} — архив`,
            sourcePath: job.sourcePath,
            enabled: job.enabled,
            schedule: structuredClone(job.schedule),
            mode: 'archive',
            archiveRetention: legacyArchiveRetention,
            size: '—',
            filesCount: 0,
            lastRun: null,
            lastStatus: 'never',
          });
        }
      }
      loadedState.schemaVersion = stateSchemaVersion;
      stateNeedsMigration = true;
    }
    return loadedState;
  } catch (error) {
    if (error.code === 'ENOENT') return defaultState();
    throw new Error(`Не удалось прочитать файл состояния ${statePath}: ${error.message}`);
  }
}

let state = await loadState();
const apiToken = apiTokenPath ? (await readFile(apiTokenPath, 'utf8')).trim() : '';
if (apiTokenPath && !apiToken) throw new Error(`API token file is empty: ${apiTokenPath}`);
const interruptedJobs = state.jobs.filter(job => job.lastStatus === 'running');
for (const job of interruptedJobs) {
  if (job.mode === 'history' && job.syncStatus === 'success') {
    job.lastStatus = 'partial';
    job.historyStatus = 'error';
  } else {
    job.lastStatus = 'error';
    if (job.mode === 'history') {
      job.syncStatus = 'error';
      job.historyStatus = 'not-run';
    }
  }
}
try {
  await chmod(statePath, 0o600);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
let saveQueue = Promise.resolve();

function saveState() {
  const snapshot = `${JSON.stringify(state, null, 2)}\n`;
  const temporaryPath = `${statePath}.${randomUUID()}.tmp`;
  const operation = saveQueue.then(async () => {
    try {
      await writeFile(temporaryPath, snapshot, { mode: 0o600 });
      await rename(temporaryPath, statePath);
    } catch (error) {
      try {
        await unlink(temporaryPath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') console.error('Failed to clean up temporary state file:', cleanupError);
      }
      throw error;
    }
  });
  saveQueue = operation.catch(error => {
    console.error('Failed to save application state:', error);
  });
  return operation;
}

if (stateNeedsMigration) await saveState();

function publicState() {
  const publicData = { ...state };
  delete publicData.schemaVersion;
  return {
    ...publicData,
    jobs: state.jobs.map(job => {
      if (!job.pendingDeletionApproval) return job;
      const {
        token, deletionCount, deletionFileCount, destinationFileCount, percentage, paths, omittedCount,
      } = job.pendingDeletionApproval;
      const pendingDeletionApproval = {
        token, deletionCount, deletionFileCount, destinationFileCount, percentage, paths, omittedCount,
      };
      return { ...job, pendingDeletionApproval };
    }),
    smbConfig: {
      ...state.smbConfig,
      password: '',
      passwordConfigured: Boolean(state.smbConfig.password),
    },
    backend: {
      platform: process.platform,
      canRunBackups: process.platform === 'linux',
    },
  };
}

async function addLog(level, message, jobName) {
  state.logs.unshift({
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    level,
    message,
    jobName,
  });
  const retentionStart = Date.now() - state.settings.logRetention * 24 * 60 * 60 * 1000;
  state.logs = state.logs.filter(log => {
    const timestamp = Date.parse(log.timestamp);
    return Number.isNaN(timestamp) || timestamp >= retentionStart;
  }).slice(0, 1000);
  await saveState();
}

for (const job of interruptedJobs) {
  if (job.lastStatus === 'partial') {
    await addLog(
      'warning',
      'Backend перезапущен во время создания снимка истории. Синхронизация завершилась, снимок требует повторного запуска.',
      job.name,
    );
  } else {
    await addLog('error', 'Backend перезапущен до завершения задания.', job.name);
  }
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

function isAuthorized(request) {
  if (!apiTokenPath) return true;
  const expected = Buffer.from(`backup:${apiToken}`).toString('base64');
  const supplied = request.headers.authorization?.match(/^Basic ([A-Za-z0-9+/=]+)$/)?.[1];
  return supplied === expected;
}

async function readJson(request) {
  if (!request.headers['content-type']?.startsWith('application/json')) {
    const error = new Error('Для этого запроса требуется Content-Type: application/json.');
    error.status = 415;
    throw error;
  }
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > maxRequestBytes) {
      const error = new Error('Размер запроса превышает 1 МБ.');
      error.status = 413;
      throw error;
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(body || '{}');
  } catch {
    const error = new Error('Некорректный JSON в запросе.');
    error.status = 400;
    throw error;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const error = new Error('Тело запроса должно быть JSON-объектом.');
    error.status = 400;
    throw error;
  }
  return parsed;
}

function requireString(value, field, maxLength = 500) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxLength) {
    const error = new Error(`Поле «${field}» обязательно и должно содержать не более ${maxLength} символов.`);
    error.status = 400;
    throw error;
  }
  return value.trim();
}

function validateSchedule(schedule) {
  const validTypes = ['manual', 'hourly', 'daily', 'weekly'];
  if (!schedule || !validTypes.includes(schedule.type)) {
    const error = new Error('Указан неподдерживаемый тип расписания.');
    error.status = 400;
    throw error;
  }
  if (schedule.type !== 'manual' && schedule.type !== 'hourly' &&
      (typeof schedule.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time))) {
    const error = new Error('Время расписания должно быть в формате ЧЧ:ММ.');
    error.status = 400;
    throw error;
  }
  if (schedule.type === 'weekly' && (!Number.isInteger(schedule.dayOfWeek) || schedule.dayOfWeek < 0 || schedule.dayOfWeek > 6)) {
    const error = new Error('Для еженедельного расписания укажите день недели от 0 до 6.');
    error.status = 400;
    throw error;
  }
  return structuredClone(schedule);
}

function validateJobMode(mode) {
  if (!['sync', 'history', 'archive'].includes(mode)) {
    const error = new Error('Выберите режим задания: синхронизация, история или архивирование.');
    error.status = 400;
    throw error;
  }
  return mode;
}

function validateRetention(value, field, fallback = 10) {
  const retention = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(retention) || retention < 1 || retention > 100) {
    const error = new Error(`Количество хранимых ${field} должно быть целым числом от 1 до 100.`);
    error.status = 400;
    throw error;
  }
  return retention;
}

function runCommand(command, args, options = {}) {
  const { onStdout, onStderr, jobId, ...spawnOptions } = options;
  if (jobId && cancelledJobs.has(jobId)) return Promise.reject(new Error('Задание остановлено.'));
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        LC_ALL: command === 'rsync' ? 'C.UTF-8' : 'C',
        ...(command === 'rsync' ? { LANG: 'C.UTF-8' } : {}),
      },
      ...spawnOptions,
    });
    if (jobId) activeProcesses.set(jobId, child);
    let stdout = '';
    let stderr = '';
    const appendOutput = (current, chunk) => `${current}${chunk.toString()}`.slice(-100_000);
    child.stdout.on('data', chunk => {
      stdout = appendOutput(stdout, chunk);
      onStdout?.(chunk.toString());
    });
    child.stderr.on('data', chunk => {
      stderr = command === 'rsync' ? `${stderr}${chunk.toString()}` : appendOutput(stderr, chunk);
      onStderr?.(chunk.toString());
    });
    child.once('error', error => {
      if (jobId && activeProcesses.get(jobId) === child) activeProcesses.delete(jobId);
      reject(error);
    });
    child.once('close', (code, signal) => {
      if (jobId && activeProcesses.get(jobId) === child) activeProcesses.delete(jobId);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      const status = code === null
        ? `${command} завершился по сигналу ${signal || 'неизвестно'}`
        : `${command} завершился с кодом ${code}`;
      const details = stderr.trim() || 'Команда не сообщила подробностей в stderr.';
      const explanation = command === 'rsync' && code === 23
        ? 'Код 23 rsync: частичная передача из-за ошибки; ниже приведён исходный stderr.\n'
        : '';
      const commandError = new Error(`${status}:\n${explanation}${details}`);
      commandError.command = command;
      commandError.args = [...args];
      commandError.exitCode = code;
      commandError.signal = signal;
      commandError.stderr = stderr;
      reject(commandError);
    });
  });
}

function getRsyncProblemPaths(stderr) {
  const paths = new Set();
  const pathPattern = /\b(?:mkdir|mkstemp|mknod|symlink|link_stat|change_dir|open|unlink|rename|set_times|chmod|chown)\s+"((?:\\.|[^"\\])*)"/g;
  for (const match of stderr.matchAll(pathPattern)) paths.add(match[1]);
  return [...paths];
}

function isRetryableRsyncError(error) {
  const stderr = error.stderr || error.message;
  if (/\b(?:EINVAL|EACCES|ENOSPC|EROFS|ENOENT)\b|Invalid argument \(22\)|Permission denied \(13\)|No space left on device|Read-only file system|No such file or directory/i.test(stderr)) {
    return false;
  }
  if (/\b(?:EHOSTDOWN|EHOSTUNREACH|ENETUNREACH|ENOTCONN|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EIO)\b|Host is down|No route to host|Network is unreachable|Connection (?:timed out|reset|refused|aborted|closed)|Broken pipe|Input\/output error|socket I\/O error|error in socket IO/i.test(stderr)) {
    return true;
  }
  return [10, 12, 30, 35].includes(error.exitCode);
}

async function runRsync(args, { jobId, onStdout, onStderr, source, destination, attempt = 1, attempts = 1 }) {
  try {
    return await runCommand('rsync', args, { jobId, onStdout, onStderr });
  } catch (error) {
    const stderr = error.stderr?.trim() || '';
    const problemPaths = getRsyncProblemPaths(stderr || error.message);
    const code = error.exitCode === null || error.exitCode === undefined ? 'не определён' : error.exitCode;
    const lines = [
      `Попытка rsync: ${attempt}/${attempts}.`,
      `Источник: ${source}`,
      `Назначение: ${destination}`,
      `Команда: rsync ${JSON.stringify(args)}`,
      `Код завершения: ${code}${error.exitCode === 23 ? ' (rsync завершился с кодом 23; частичная передача из-за ошибки)' : ''}.`,
    ];
    if (problemPaths.length > 0) lines.push(`Проблемный путь: ${problemPaths.join('; ')}`);
    if (error.stderr === undefined) lines.push(`Ошибка запуска: ${error.message}`);
    lines.push(`Исходный stderr:\n${stderr || 'Команда не сообщила подробностей в stderr.'}`);
    const diagnosticError = new Error(lines.join('\n'), { cause: error });
    diagnosticError.command = 'rsync';
    diagnosticError.args = [...args];
    diagnosticError.exitCode = error.exitCode;
    diagnosticError.stderr = error.stderr || '';
    diagnosticError.retryable = isRetryableRsyncError(error);
    diagnosticError.problemPaths = problemPaths;
    throw diagnosticError;
  }
}

async function withCredentials(callback) {
  const credentialsDir = path.join(dataDir, `credentials-${randomUUID()}`);
  await mkdir(credentialsDir, { mode: 0o700 });
  const credentialsPath = path.join(credentialsDir, 'smb-credentials');
  const { username, password, domain } = state.smbConfig;
  await writeFile(credentialsPath, `username=${username}\npassword=${password}\ndomain=${domain}\n`, { mode: 0o600 });
  try {
    return await callback(credentialsPath);
  } finally {
    await rm(credentialsDir, { recursive: true, force: true });
  }
}

function validateSmbConfig(input) {
  const server = requireString(input.server, 'сервер', 253);
  const share = requireString(input.share, 'общий ресурс', 255);
  const username = requireString(input.username, 'пользователь', 256);
  const password = typeof input.password === 'string' ? input.password : '';
  const domain = typeof input.domain === 'string' ? input.domain.trim() : 'WORKGROUP';
  const mountPoint = requireString(input.mountPoint, 'точка монтирования', 1024);
  if (/[\\/\s]/.test(server) || /[\\/\s]/.test(share) || /[\r\n]/.test(username + password + domain)) {
    const error = new Error('Проверьте сервер, имя ресурса и учётные данные.');
    error.status = 400;
    throw error;
  }
  if (!path.isAbsolute(mountPoint) || path.resolve(mountPoint) === path.parse(mountPoint).root) {
    const error = new Error('Точка монтирования должна быть абсолютным путём, отличным от корня файловой системы.');
    error.status = 400;
    throw error;
  }
  return { server, share, username, password, domain, mountPoint, connected: false };
}

function assertSeparatePaths(source, mountPoint) {
  const isWithin = (candidate, parent) => {
    const relative = path.relative(parent, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  if (isWithin(source, mountPoint) || isWithin(mountPoint, source)) {
    const error = new Error('Источник и точка монтирования не должны находиться друг внутри друга.');
    error.status = 400;
    throw error;
  }
}

function safeDirectoryName(name) {
  const safeName = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  return safeName && safeName !== '.' && safeName !== '..' ? safeName : '_';
}

async function testSmbConnection() {
  if (process.platform !== 'linux') {
    const error = new Error('Проверка SMB и монтирование пока поддерживаются только в Linux.');
    error.status = 501;
    throw error;
  }
  return withCredentials(credentialsPath =>
    runCommand('smbclient', [`//${state.smbConfig.server}/${state.smbConfig.share}`, '-A', credentialsPath, '-c', 'ls'], { timeout: 15000 }),
  );
}

function diagnosticResult(id, label, status, message, details, capacity) {
  return {
    id,
    label,
    status,
    message,
    ...(details ? { details } : {}),
    ...(capacity ? { capacity } : {}),
  };
}

function commandAvailable(command) {
  return (process.env.PATH || '').split(path.delimiter).some(directory => {
    try {
      accessSync(path.resolve(directory || '.', command), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

async function captureDiagnostic(id, label, check) {
  try {
    return await check();
  } catch (error) {
    return diagnosticResult(id, label, 'error', error instanceof Error ? error.message : String(error));
  }
}

function readMountInfo(mountPoint) {
  const result = spawnSync('findmnt', ['-n', '-o', 'SOURCE,FSTYPE,OPTIONS', '--mountpoint', mountPoint], {
    encoding: 'utf8',
    timeout: 5000,
  });
  if (result.error) {
    throw new Error(`Не удалось проверить точку монтирования: ${result.error.message}`);
  }
  if (result.status === 1) return null;
  if (result.status !== 0) {
    throw new Error(`Не удалось проверить точку монтирования: ${result.stderr.trim() || 'findmnt завершился с ошибкой.'}`);
  }
  const [source, filesystemType, options] = result.stdout.trim().split(/\s+/);
  if (!source || !filesystemType || !options) {
    throw new Error(`Не удалось прочитать параметры точки монтирования ${mountPoint}.`);
  }
  return { source, filesystemType, options: new Set(options.split(',')) };
}

function getSmbMountProblem(mount, server, share) {
  const expectedSource = `//${server}/${share}`;
  if (mount.source !== expectedSource) return `смонтирован другой ресурс (${mount.source}).`;
  if (mount.filesystemType !== 'cifs') return `ожидается CIFS, обнаружена файловая система ${mount.filesystemType}.`;
  const missingOptions = requiredCifsOptions.filter(option => !mount.options.has(option));
  if (missingOptions.length > 0) return `отсутствуют параметры ${missingOptions.join(', ')}.`;
  return null;
}

function describeMount(mount) {
  const hiddenOptionNames = new Set(['credentials', 'domain', 'password', 'pass', 'username', 'workgroup']);
  const options = [...mount.options].map(option => {
    const separator = option.indexOf('=');
    const name = separator < 0 ? option : option.slice(0, separator);
    return hiddenOptionNames.has(name.toLowerCase()) ? `${name}=<скрыто>` : option;
  });
  return `Источник: ${mount.source}; тип: ${mount.filesystemType}; параметры: ${options.join(',')}`;
}

function checkExecutable(id, label, command) {
  if (!commandAvailable(command)) {
    return diagnosticResult(id, label, 'error', `Команда ${command} не найдена в PATH.`);
  }
  const result = spawnSync(command, ['--version'], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) {
    return diagnosticResult(id, label, 'warning', `Команда найдена, но не удалось прочитать версию: ${result.error.message}`);
  }
  if (result.status !== 0) {
    return diagnosticResult(
      id,
      label,
      'warning',
      'Команда найдена, но проверка версии завершилась с ошибкой.',
      (result.stderr || result.stdout || '').trim(),
    );
  }
  const version = (result.stdout || result.stderr || '').trim().split(/\r?\n/)[0];
  return diagnosticResult(id, label, 'ok', version || `Команда ${command} доступна.`);
}

function smbConfigurationIsComplete() {
  const { server, share, username, mountPoint } = state.smbConfig;
  return Boolean(server && share && username && path.isAbsolute(mountPoint) &&
    path.resolve(mountPoint) !== path.parse(mountPoint).root);
}

async function readMachineUsageBytes(machineRoot) {
  let machineRootStats;
  try {
    machineRootStats = await lstat(machineRoot);
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  if (!machineRootStats.isDirectory()) {
    throw new Error(`Каталог данных машины не является каталогом: ${machineRoot}`);
  }

  const cached = machineUsageCache;
  if (cached?.path === machineRoot) {
    if (cached.promise) return cached.promise;
    if (cached.expiresAt > Date.now()) return cached.bytes;
  }

  const cacheEntry = { path: machineRoot, promise: null, bytes: 0, expiresAt: 0 };
  cacheEntry.promise = (async () => {
    const output = await runCommand('du', ['--bytes', '--one-file-system', '--summarize', '--', machineRoot]);
    const byteCount = output.match(/^(\d+)\s/m)?.[1];
    if (!byteCount || !Number.isSafeInteger(Number(byteCount))) {
      throw new Error(`Не удалось определить объём данных машины в ${machineRoot}.`);
    }
    return Number(byteCount);
  })();
  machineUsageCache = cacheEntry;

  try {
    const bytes = await cacheEntry.promise;
    if (machineUsageCache === cacheEntry) {
      cacheEntry.promise = null;
      cacheEntry.bytes = bytes;
      cacheEntry.expiresAt = Date.now() + machineUsageCacheTtlMs;
    }
    return bytes;
  } catch (error) {
    if (machineUsageCache === cacheEntry) machineUsageCache = null;
    throw error;
  }
}

async function readMountedSmbSpace() {
  const { server, share, mountPoint } = state.smbConfig;
  if (!server || !share || !mountPoint) {
    return { available: false, status: 'warning', message: 'Сначала заполните настройки SMB.' };
  }
  const mount = readMountInfo(mountPoint);
  if (!mount) {
    return {
      available: false,
      status: 'warning',
      message: `Ресурс не смонтирован в ${mountPoint}. Диагностика не подключает SMB автоматически.`,
    };
  }
  const mountDetails = describeMount(mount);
  const mountProblem = getSmbMountProblem(mount, server, share);
  if (mountProblem) {
    return {
      available: false,
      status: 'error',
      message: `Неподходящее SMB-монтирование в ${mountPoint}: ${mountProblem}`,
      mountDetails,
    };
  }
  const filesystem = await statfs(mountPoint);
  const totalBytes = filesystem.blocks * filesystem.bsize;
  const freeBytes = filesystem.bavail * filesystem.bsize;
  const machineName = os.hostname();
  const machineRoot = path.join(mountPoint, safeDirectoryName(machineName));
  const machineUsedBytes = await readMachineUsageBytes(machineRoot);
  return {
    available: true,
    status: freeBytes === 0 ? 'error' : 'ok',
    message: freeBytes === 0 ? 'На SMB-ресурсе не осталось свободного места.' : 'Сетевое хранилище доступно.',
    mountDetails,
    totalBytes,
    usedBytes: Math.max(0, totalBytes - freeBytes),
    freeBytes,
    machineName,
    machineUsedBytes,
  };
}

async function runSystemDiagnostics() {
  const checks = await Promise.all([
    captureDiagnostic('os', 'ОС Linux', async () => process.platform === 'linux'
      ? diagnosticResult('os', 'ОС Linux', 'ok', `${os.type()} ${os.release()}`)
      : diagnosticResult('os', 'ОС Linux', 'error', `Текущая ОС ${os.type()}; резервирование поддерживается в Linux.`)),
    captureDiagnostic('rsync', 'rsync', async () => checkExecutable('rsync', 'rsync', 'rsync')),
    captureDiagnostic('tar', 'tar', async () => checkExecutable('tar', 'tar', 'tar')),
    captureDiagnostic('smbclient', 'smbclient', async () => checkExecutable('smbclient', 'smbclient', 'smbclient')),
    captureDiagnostic('mount-cifs', 'mount.cifs', async () => checkExecutable('mount-cifs', 'mount.cifs', 'mount.cifs')),
    captureDiagnostic('systemd', 'systemd', async () => {
      const executable = checkExecutable('systemd', 'systemd', 'systemctl');
      if (executable.status !== 'ok') return executable;
      const result = spawnSync('systemctl', ['is-system-running'], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, LC_ALL: 'C' },
      });
      if (result.error) return diagnosticResult('systemd', 'systemd', 'error', result.error.message);
      const serviceState = (result.stdout || result.stderr || '').trim();
      if (serviceState === 'running') return diagnosticResult('systemd', 'systemd', 'ok', 'systemd работает.');
      if (serviceState === 'degraded') {
        return diagnosticResult('systemd', 'systemd', 'warning', 'systemd работает в режиме degraded; проверьте состояние служб.');
      }
      return diagnosticResult('systemd', 'systemd', 'error', `systemd недоступен или не работает (${serviceState || `код ${result.status}`}).`);
    }),
    captureDiagnostic('smb-config', 'Конфигурация SMB', async () => {
      if (!smbConfigurationIsComplete()) {
        return diagnosticResult('smb-config', 'Конфигурация SMB', 'warning', 'Укажите сервер, общий ресурс, пользователя и допустимую точку монтирования.');
      }
      const { server, share, mountPoint } = state.smbConfig;
      return diagnosticResult('smb-config', 'Конфигурация SMB', 'ok', `//${server}/${share}`, `Точка монтирования: ${mountPoint}`);
    }),
    captureDiagnostic('smb-access', 'Доступность SMB', async () => {
      if (!smbConfigurationIsComplete()) {
        return diagnosticResult('smb-access', 'Доступность SMB', 'warning', 'Проверка пропущена: настройте SMB.');
      }
      if (!commandAvailable('smbclient')) {
        return diagnosticResult('smb-access', 'Доступность SMB', 'error', 'Проверка невозможна: не найдена команда smbclient.');
      }
      const startedAt = Date.now();
      await testSmbConnection();
      return diagnosticResult(
        'smb-access',
        'Доступность SMB',
        'ok',
        'Подключение и чтение общего ресурса подтверждены.',
        `Проверка заняла ${((Date.now() - startedAt) / 1000).toFixed(1)} с.`,
      );
    }),
    captureDiagnostic('local-storage', 'Локальный диск', async () => {
      await access(dataDir, constants.R_OK | constants.W_OK | constants.X_OK);
      const filesystem = await statfs(dataDir);
      const totalBytes = filesystem.blocks * filesystem.bsize;
      const freeBytes = filesystem.bavail * filesystem.bsize;
      return diagnosticResult(
        'local-storage',
        'Локальный диск',
        freeBytes === 0 ? 'error' : 'ok',
        freeBytes === 0 ? 'Нет свободного места для локальных данных.' : 'Каталог данных доступен для чтения и записи.',
        `Каталог: ${dataDir}`,
        { totalBytes, freeBytes },
      );
    }),
    captureDiagnostic('smb-mount', 'Точка монтирования SMB', async () => {
      const space = await readMountedSmbSpace();
      return diagnosticResult('smb-mount', 'Точка монтирования SMB', space.status, space.message, space.mountDetails);
    }),
    captureDiagnostic('smb-storage', 'Свободное место на SMB', async () => {
      const space = await readMountedSmbSpace();
      if (!space.available) return diagnosticResult('smb-storage', 'Свободное место на SMB', space.status, space.message);
      return diagnosticResult(
        'smb-storage',
        'Свободное место на SMB',
        space.status,
        space.message,
        undefined,
        { totalBytes: space.totalBytes, usedBytes: space.usedBytes, freeBytes: space.freeBytes },
      );
    }),
  ]);
  return { checkedAt: new Date().toISOString(), checks };
}

async function mountShare(sourcePath) {
  const { server, share, mountPoint } = state.smbConfig;
  try {
    const existingMount = readMountInfo(mountPoint);
    if (existingMount) {
      const mountProblem = getSmbMountProblem(existingMount, server, share);
      if (mountProblem) throw new Error(`Точка ${mountPoint} уже занята неподходящим монтированием: ${mountProblem}`);
    }

    if (!existingMount) await mkdir(mountPoint, { recursive: true });
    const resolvedMountPoint = await realpath(mountPoint);
    if (sourcePath) assertSeparatePaths(sourcePath, resolvedMountPoint);

    if (existingMount) return resolvedMountPoint;

    await withCredentials(credentialsPath =>
      runCommand('mount.cifs', [`//${server}/${share}`, mountPoint, '-o', `credentials=${credentialsPath},iocharset=utf8,file_mode=0700,dir_mode=0700,_netdev`]),
    );
    return resolvedMountPoint;
  } catch (error) {
    if (['EHOSTDOWN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTCONN', 'EIO'].includes(error.code)) {
      throw new Error(`SMB-ресурс //${server}/${share} в точке ${mountPoint} недоступен (${error.code}). Проверьте сеть и состояние CIFS-монтирования.`);
    }
    throw error;
  }
}

async function verifySmbUtf8(mountPoint) {
  const testDirectory = path.join(mountPoint, `.__backup-manager-utf8-тест-${randomUUID()}`);
  try {
    await mkdir(testDirectory);
  } catch (error) {
    throw new Error(`Проверка UTF-8 SMB не пройдена: не удалось создать тестовый каталог с русским именем. ${error.message}`);
  }
  try {
    await rmdir(testDirectory);
  } catch (error) {
    throw new Error(`Проверка UTF-8 SMB не пройдена: каталог с русским именем создан, но не удалён (${testDirectory}). ${error.message}`);
  }
}

async function runBackup(jobId, dryRun = false, manual = true, approvalPlan = null) {
  const job = state.jobs.find(item => item.id === jobId);
  if (!job) {
    const error = new Error('Задание не найдено.');
    error.status = 404;
    throw error;
  }
  const updateStatus = await readUpdateStatus(dataDir);
  if (updateInstallStarting || updateStatus.status === 'installing') {
    const error = new Error('Нельзя запускать синхронизацию во время установки обновления.');
    error.status = 409;
    throw error;
  }
  if (runningJobs.has(jobId)) {
    const error = new Error('Это задание уже выполняется.');
    error.status = 409;
    throw error;
  }
  if (job.pendingDeletionApproval && job.pendingDeletionApproval.token !== approvalPlan?.token) {
    const error = new Error('Для этого задания ожидается подтверждение массового удаления.');
    error.status = 409;
    throw error;
  }
  if (approvalPlan && job.pendingDeletionApproval?.token !== approvalPlan.token) {
    const error = new Error('Подтверждение удаления устарело. Запустите проверку ещё раз.');
    error.status = 409;
    throw error;
  }
  if (process.platform !== 'linux') {
    const error = new Error('Запуск резервного копирования сейчас поддерживается только в Linux.');
    error.status = 501;
    throw error;
  }
  if (!state.smbConfig.server || !state.smbConfig.share || !state.smbConfig.username) {
    const error = new Error('Сначала настройте SMB-подключение.');
    error.status = 400;
    throw error;
  }

  const previousStatus = approvalPlan?.previousStatus || job.lastStatus;
  runningJobs.add(jobId);
  cancelledJobs.delete(jobId);
  try {
    const sourcePath = path.resolve(job.sourcePath);
    const sourceStats = await stat(sourcePath);
    if (!sourceStats.isDirectory()) throw new Error(`Источник не является каталогом: ${sourcePath}`);
    assertSeparatePaths(sourcePath, path.resolve(state.smbConfig.mountPoint));
    job.lastStatus = 'running';
    if (job.mode === 'history' && !dryRun) {
      job.syncStatus = 'running';
      job.historyStatus = 'not-run';
    }
    job.pendingDeletionApproval = undefined;
    await saveState();
    await addLog('info', dryRun ? 'Проверка синхронизации запущена.' : 'Синхронизация запущена.', job.name);
    pendingJobs.push({ jobId, dryRun, previousStatus, manual, approvalPlan });
  } catch (error) {
    runningJobs.delete(jobId);
    job.lastStatus = previousStatus;
    if (!error.status) error.status = 400;
    throw error;
  }
  void drainQueue();
}

function getTarChangedFiles(error) {
  if (!(error instanceof Error)) return null;
  const diagnostic = error.message.match(/^tar завершился с кодом 1:\n([\s\S]+)$/)?.[1];
  if (!diagnostic) return null;
  const changedFiles = [];
  for (const line of diagnostic.split(/\r?\n/).filter(Boolean)) {
    const changedFile = line.match(/^tar: (.+): (?:file changed as we read it|file removed before we read it)$/i)?.[1];
    if (changedFile) {
      changedFiles.push(changedFile);
    } else if (line !== 'tar: Exiting with failure status due to previous errors') {
      return null;
    }
  }
  return changedFiles.length > 0 ? changedFiles : null;
}

async function createArchive(destination, archiveDirectory, archivePrefix, retention, jobId) {
  await mkdir(archiveDirectory, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archivePath = path.join(archiveDirectory, `${archivePrefix}-${timestamp}.tar.gz`);
  const temporaryArchivePath = `${archivePath}.${randomUUID()}.tmp`;
  try {
    await runCommand('tar', ['-czf', temporaryArchivePath, '-C', destination, '.'], { jobId });
    await runCommand('tar', ['-tzf', temporaryArchivePath], { jobId });
    await rename(temporaryArchivePath, archivePath);
  } catch (error) {
    try {
      await unlink(temporaryArchivePath);
    } catch (cleanupError) {
      if (cleanupError.code !== 'ENOENT') {
        throw new Error(
          `Не удалось удалить временный архив ${temporaryArchivePath}: ${cleanupError.message}`,
          { cause: error },
        );
      }
    }
    const changedFiles = getTarChangedFiles(error);
    if (changedFiles) return { skipped: true, changedFiles };
    throw error;
  }
  const archives = (await readdir(archiveDirectory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.startsWith(`${archivePrefix}-`) && entry.name.endsWith('.tar.gz'))
    .sort((left, right) => right.name.localeCompare(left.name));
  await Promise.all(archives.slice(retention).map(entry => unlink(path.join(archiveDirectory, entry.name))));
  return { skipped: false };
}

async function createArchiveWithRetry(destination, archiveDirectory, archivePrefix, retention, jobId, jobName) {
  const maxAttempts = 3;
  let result;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    result = await createArchive(destination, archiveDirectory, archivePrefix, retention, jobId);
    if (!result.skipped || attempt === maxAttempts) return result;
    await addLog(
      'warning',
      `Снимок пропущен: файлы менялись во время чтения (${result.changedFiles.join(', ')}). Повтор ${attempt + 1}/${maxAttempts} через 3 секунды.`,
      jobName,
    );
    await new Promise(resolve => setTimeout(resolve, 3000));
    if (cancelledJobs.has(jobId)) throw new Error('Задание остановлено.');
  }
  return result;
}

function acquireDestinationLock(destination) {
  const lockKey = path.resolve(destination);
  if (destinationLocks.has(lockKey)) {
    throw new Error(`Для каталога уже выполняется другое задание: ${destination}`);
  }
  destinationLocks.add(lockKey);
  return lockKey;
}

function createDeletionCollector() {
  let pendingText = '';
  let deletionCount = 0;
  let deletionFileCount = 0;
  const paths = [];
  const hash = createHash('sha256');

  const processLine = line => {
    const match = line.match(/^\*deleting\s+(.*)$/);
    if (!match) return;
    const deletedPath = match[1];
    deletionCount += 1;
    if (!deletedPath.endsWith('/')) deletionFileCount += 1;
    hash.update(`${deletedPath}\n`);
    if (paths.length < maxDeletionPreviewItems) paths.push(deletedPath);
  };

  return {
    push(chunk) {
      const lines = `${pendingText}${chunk}`.split(/\r?\n/);
      pendingText = lines.pop() || '';
      lines.forEach(processLine);
    },
    finish() {
      if (pendingText) processLine(pendingText);
      return {
        deletionCount,
        deletionFileCount,
        paths,
        omittedCount: Math.max(0, deletionCount - paths.length),
        fingerprint: hash.digest('hex'),
      };
    },
  };
}

async function countDestinationFiles(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isDirectory()) count += await countDestinationFiles(path.join(directory, entry.name));
    else if (entry.isFile() || entry.isSymbolicLink()) count += 1;
  }
  return count;
}

function deletionListMessage(deletions) {
  if (!deletions.deletionCount) return '';
  const listedPaths = deletions.paths.join('\n');
  const omittedMessage = deletions.omittedCount
    ? `\n… и ещё ${deletions.omittedCount} записей.`
    : '';
  return `\n${listedPaths}${omittedMessage}`;
}

function deletionPercentage(deletionFileCount, destinationFileCount) {
  if (destinationFileCount === 0) return deletionFileCount === 0 ? 0 : 100;
  return deletionFileCount / destinationFileCount * 100;
}

function getDeletedFileCount(output) {
  const statistics = output.match(/Number of deleted files:\s*[\d,]+\s*\(([^)]*)\)/)?.[1];
  if (!statistics) return null;
  const fileCounts = [...statistics.matchAll(/(?:reg|link):\s*([\d,]+)/g)]
    .map(match => Number(match[1].replaceAll(',', '')));
  return fileCounts.length ? fileCounts.reduce((total, count) => total + count, 0) : 0;
}

async function executeBackup({ jobId, dryRun, previousStatus, manual, approvalPlan }) {
  const job = state.jobs.find(item => item.id === jobId);
  if (!job) return;
  let cancelled = false;
  let destinationLockKey;
  try {
    const sourcePath = await realpath(path.resolve(job.sourcePath));
    const sourceStats = await stat(sourcePath);
    if (!sourceStats.isDirectory()) throw new Error(`Источник не является каталогом: ${sourcePath}`);
    assertSeparatePaths(sourcePath, path.resolve(state.smbConfig.mountPoint));
    const mountPoint = await mountShare(sourcePath);
    if (!dryRun) await verifySmbUtf8(mountPoint);
    const machineRoot = path.join(mountPoint, safeDirectoryName(os.hostname()));
    const lockDestination = job.mode === 'archive'
      ? path.join(machineRoot, 'archives', `${safeDirectoryName(job.name)}-${job.id.slice(0, 8)}`)
      : path.join(machineRoot, safeDirectoryName(job.name));
    destinationLockKey = acquireDestinationLock(lockDestination);
    const settings = state.settings;

    if (job.mode === 'archive') {
      if (dryRun) {
        await runCommand('tar', ['-czf', os.devNull, '-C', sourcePath, '.'], { jobId });
        await addLog('success', 'Проверка архивного задания завершена без сохранения архива.', job.name);
        job.lastStatus = previousStatus;
        return;
      }

      job.progressMessage = 'Создание архива…';
      const archiveDirectory = path.join(
        machineRoot,
        'archives',
        `${safeDirectoryName(job.name)}-${job.id.slice(0, 8)}`,
      );
      const archiveResult = await createArchiveWithRetry(
        sourcePath,
        archiveDirectory,
        'backup',
        job.archiveRetention || 1,
        jobId,
        job.name,
      );
      job.lastStatus = archiveResult.skipped ? 'error' : 'success';
      job.lastRun = new Date().toLocaleString('ru-RU', { hour12: false });
      await saveState();
      if (archiveResult.skipped) {
        const changedFiles = archiveResult.changedFiles || [];
        const filesMessage = changedFiles.length
          ? ` Изменявшиеся файлы: ${changedFiles.slice(0, 5).join(', ')}${changedFiles.length > 5 ? ` и ещё ${changedFiles.length - 5}` : ''}.`
          : '';
        await addLog('warning', `Архив не создан: файлы менялись во время архивирования. Предыдущие архивы сохранены.${filesMessage}`, job.name);
      } else {
        await addLog('success', 'Архивное резервирование завершено.', job.name);
      }
      return;
    }

    const destination = path.join(machineRoot, safeDirectoryName(job.name));
    if (!dryRun) await mkdir(destination, { recursive: true });
    const baseArgs = [
      '-a',
      '--no-links',
      '--no-devices',
      '--no-specials',
      '--one-file-system',
      '--stats',
    ];
    baseArgs.push(...settings.excludePatterns.map(pattern => `--exclude=${pattern}`));
    if (settings.excludeLargeFiles) baseArgs.push(`--max-size=${settings.maxFileSizeMB}MB`);
    if (settings.compression) baseArgs.push('-z');
    if (settings.verbose) baseArgs.push('-v');
    if (settings.inPlace && job.mode !== 'history') baseArgs.push('--inplace');
    if (settings.bandwidthLimit > 0) baseArgs.push(`--bwlimit=${settings.bandwidthLimit * 1000}`);

    const buildRsyncArgs = isDryRun => {
      const args = [...baseArgs];
      if (settings.deleteExtra) args.push(settings.deleteDelay ? '--delete-delay' : '--delete');
      if (isDryRun) args.push('--dry-run', '--itemize-changes');
      else {
        args.push('--info=progress2');
        if (settings.deleteExtra) args.push('--itemize-changes');
      }
      args.push(`${sourcePath}${path.sep}`, `${destination}${path.sep}`);
      return args;
    };

    let result;
    let progressOutput = '';
    if (dryRun) {
      const deletions = createDeletionCollector();
      result = await runRsync(buildRsyncArgs(true), {
        jobId,
        source: sourcePath,
        destination,
        onStdout: chunk => deletions.push(chunk),
      });
      const deletionSummary = deletions.finish();
      const report = deletionSummary.deletionCount
        ? `Будут удалены:${deletionListMessage(deletionSummary)}`
        : 'Проверка завершена. Файлов для удаления не обнаружено.';
      await addLog(deletionSummary.deletionCount ? 'warning' : 'success', report, job.name);
      job.lastStatus = previousStatus;
      return;
    }

    if (settings.deleteExtra) {
      const preflightDeletions = createDeletionCollector();
      const preflightOutput = await runRsync(buildRsyncArgs(true), {
        jobId,
        source: sourcePath,
        destination,
        onStdout: chunk => preflightDeletions.push(chunk),
      });
      const plannedDeletions = preflightDeletions.finish();
      plannedDeletions.deletionFileCount =
        getDeletedFileCount(preflightOutput) ?? plannedDeletions.deletionFileCount;
      const destinationFileCount = await countDestinationFiles(destination);
      const percentage = deletionPercentage(plannedDeletions.deletionFileCount, destinationFileCount);
      const massDeletion = percentage > massDeletionThresholdPercent;

      if (plannedDeletions.deletionCount > 0) {
        const summary = `Предварительный план удаления: ${plannedDeletions.deletionFileCount} файлов из ${destinationFileCount} (${percentage.toFixed(1)}%).`;
        if (massDeletion && !manual) {
          job.lastStatus = 'cancelled';
          if (job.mode === 'history') {
            job.syncStatus = 'not-run';
            job.historyStatus = 'not-run';
          }
          job.lastRun = new Date().toLocaleString('ru-RU', { hour12: false });
          await saveState();
          await addLog(
            'warning',
            `Запуск по расписанию автоматически отменён: планируемое удаление превышает порог ${massDeletionThresholdPercent}%. ${summary}${deletionListMessage(plannedDeletions)}`,
            job.name,
          );
          return;
        }

        const approvedPlanMatches = approvalPlan &&
          plannedDeletions.fingerprint === approvalPlan.fingerprint &&
          destinationFileCount === approvalPlan.destinationFileCount;
        if (massDeletion && !approvedPlanMatches) {
          job.pendingDeletionApproval = {
            token: randomUUID(),
            deletionCount: plannedDeletions.deletionCount,
            deletionFileCount: plannedDeletions.deletionFileCount,
            destinationFileCount,
            percentage,
            paths: plannedDeletions.paths,
            omittedCount: plannedDeletions.omittedCount,
            fingerprint: plannedDeletions.fingerprint,
            previousStatus,
          };
          job.lastStatus = 'awaitingConfirmation';
          if (job.mode === 'history') {
            job.syncStatus = 'not-run';
            job.historyStatus = 'not-run';
          }
          await saveState();
          await addLog(
            'warning',
            `Синхронизация ожидает подтверждения массового удаления (порог более ${massDeletionThresholdPercent}%). ${summary}${deletionListMessage(plannedDeletions)}`,
            job.name,
          );
          return;
        }

        await addLog('warning', `${summary}${deletionListMessage(plannedDeletions)}`, job.name);
      }
    }

    if (cancelledJobs.has(jobId)) throw new Error('Задание остановлено.');
    let actualDeletions;
    for (let attempt = 1; attempt <= settings.retries; attempt += 1) {
      const deletionCollector = settings.deleteExtra ? createDeletionCollector() : null;
      try {
        result = await runRsync(buildRsyncArgs(false), {
          jobId,
          source: sourcePath,
          destination,
          attempt,
          attempts: settings.retries,
          onStdout: chunk => deletionCollector?.push(chunk),
          onStderr: chunk => {
            progressOutput = `${progressOutput}${chunk}`.slice(-2000);
            const percentages = [...progressOutput.matchAll(/(\d{1,3})%/g)];
            if (percentages.length) {
              job.progress = Math.min(100, Number(percentages.at(-1)[1]));
              job.progressMessage = `Передача данных: ${job.progress}%`;
            }
          },
        });
        actualDeletions = deletionCollector?.finish();
        if (actualDeletions) {
          actualDeletions.deletionFileCount =
            getDeletedFileCount(result) ?? actualDeletions.deletionFileCount;
        }
        break;
      } catch (error) {
        const failedAttemptDeletions = deletionCollector?.finish();
        if (failedAttemptDeletions?.deletionCount) {
          await addLog(
            'warning',
            `Во время неудачной попытки фактически удалено ${failedAttemptDeletions.deletionFileCount} файлов.${deletionListMessage(failedAttemptDeletions)}`,
            job.name,
          );
        }
        if (cancelledJobs.has(jobId)) throw error;
        if (!error.retryable) {
          throw new Error(`${error.message}\nПовтор не выполняется: ошибка не отнесена к временному сетевому сбою или сбою SMB.`, { cause: error });
        }
        if (attempt === settings.retries) {
          throw new Error(`${error.message}\nИсчерпан лимит попыток rsync (${settings.retries}).`, { cause: error });
        }
        await addLog('warning', `${error.message}\nПовтор через 2 секунды.`, job.name);
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    }

    if (cancelledJobs.has(jobId)) throw new Error('Задание остановлено.');
    if (job.mode === 'history') {
      job.syncStatus = 'success';
      job.historyStatus = 'running';
      await saveState();
    }
    if (actualDeletions?.deletionCount) {
      await addLog(
        'warning',
        `Фактически удалено ${actualDeletions.deletionFileCount} файлов.${deletionListMessage(actualDeletions)}`,
        job.name,
      );
    }

    const fileCount = result?.match(/Number of files:\s*([\d,]+)/)?.[1]?.replaceAll(',', '');
    const totalBytes = result?.match(/Total file size:\s*([\d,]+) bytes/)?.[1]?.replaceAll(',', '');
    if (fileCount) job.filesCount = Number(fileCount);
    if (totalBytes) {
      const bytes = Number(totalBytes);
      job.size = bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} ГБ` : `${(bytes / 1024 ** 2).toFixed(1)} МБ`;
    }
    let historySnapshotSkipped = false;
    let historyChangedFiles = [];
    if (job.mode === 'history') {
      job.progressMessage = 'Создание снимка истории…';
      const historyDirectory = path.join(
        machineRoot,
        'history',
        `${safeDirectoryName(job.name)}-${job.id.slice(0, 8)}`,
      );
      try {
        const snapshotResult = await createArchiveWithRetry(
          destination,
          historyDirectory,
          'snapshot',
          job.historyRetention || 10,
          jobId,
          job.name,
        );
        historySnapshotSkipped = snapshotResult.skipped;
        historyChangedFiles = snapshotResult.changedFiles || [];
        job.historyStatus = historySnapshotSkipped ? 'skipped' : 'success';
      } catch (error) {
        if (cancelledJobs.has(jobId)) throw error;
        job.syncStatus = 'success';
        job.historyStatus = 'error';
        job.lastStatus = 'partial';
        job.lastRun = new Date().toLocaleString('ru-RU', { hour12: false });
        await saveState();
        await addLog(
          'warning',
          `Синхронизация завершена успешно, но снимок истории не создан: ${error.message} Предыдущие снимки сохранены.`,
          job.name,
        );
        return;
      }
    }
    job.lastStatus = historySnapshotSkipped ? 'partial' : 'success';
    job.lastRun = new Date().toLocaleString('ru-RU', { hour12: false });
    await saveState();
    const stats = result?.match(/Number of files:.*|Total file size:.*|sent .* bytes.*received .*/g)?.join(' · ');
    if (historySnapshotSkipped) {
      const filesMessage = historyChangedFiles.length
        ? ` Изменявшиеся файлы: ${historyChangedFiles.slice(0, 5).join(', ')}${historyChangedFiles.length > 5 ? ` и ещё ${historyChangedFiles.length - 5}` : ''}.`
        : '';
      await addLog('warning', `Синхронизация завершена, но снимок истории не создан: файлы менялись во время архивирования. Предыдущие снимки сохранены.${filesMessage}${stats ? ` ${stats}` : ''}`, job.name);
    } else {
      await addLog('success', `Синхронизация завершена.${job.mode === 'history' ? ' Снимок истории создан.' : ''}${stats ? ` ${stats}` : ''}`, job.name);
    }
  } catch (error) {
    cancelled = cancelledJobs.has(jobId);
    if (cancelled) {
      job.lastStatus = 'cancelled';
      if (job.mode === 'history' && !dryRun) {
        if (job.syncStatus === 'success') {
          job.historyStatus = 'cancelled';
        } else {
          job.syncStatus = 'cancelled';
          job.historyStatus = 'not-run';
        }
      }
      await addLog('warning', 'Задание остановлено пользователем.', job.name);
    } else {
      job.lastStatus = dryRun ? previousStatus : 'error';
      if (job.mode === 'history' && !dryRun && job.syncStatus !== 'success') {
        job.syncStatus = 'error';
        job.historyStatus = 'not-run';
      }
      if (!dryRun) job.lastRun = new Date().toLocaleString('ru-RU', { hour12: false });
      const operation = job.mode === 'archive' ? 'архивного резервирования' : 'синхронизации';
      await addLog('error', `Ошибка ${operation}: ${error.message}`, job.name);
    }
  } finally {
    if (destinationLockKey) destinationLocks.delete(destinationLockKey);
    machineUsageCache = null;
    job.progress = null;
    job.progressMessage = undefined;
    runningJobs.delete(jobId);
    cancelledJobs.delete(jobId);
    await saveState();
  }
}

async function drainQueue() {
  if (processingQueue) return;
  processingQueue = true;
  try {
    while (pendingJobs.length > 0) {
      try {
        await executeBackup(pendingJobs.shift());
      } catch (error) {
        console.error('Backup queue error:', error);
      }
    }
  } finally {
    processingQueue = false;
    if (pendingJobs.length > 0) void drainQueue();
  }
}

function scheduleIsDue(job, now) {
  if (!job.enabled || !job.schedule || job.schedule.type === 'manual') return false;
  if (job.schedule.type === 'hourly') return now.getMinutes() === 0;
  if (job.schedule.time !== `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`) return false;
  return job.schedule.type === 'daily' || (job.schedule.type === 'weekly' && job.schedule.dayOfWeek === now.getDay());
}

async function recoveryRoot() {
  if (!state.smbConfig.server || !state.smbConfig.share || !state.smbConfig.username) {
    const error = new Error('Сначала настройте SMB-подключение.');
    error.status = 400;
    throw error;
  }
  const mountPoint = await mountShare();
  const root = path.join(mountPoint, safeDirectoryName(os.hostname()));
  await mkdir(root, { recursive: true });
  return root;
}

async function resolveRecoveryPath(relativePath) {
  const root = await recoveryRoot();
  const rootStats = await lstat(root);
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    const error = new Error('Каталог хранилища этой машины недоступен.');
    error.status = 400;
    throw error;
  }
  if (typeof relativePath !== 'string' || path.isAbsolute(relativePath)) {
    const error = new Error('Некорректный путь к данным восстановления.');
    error.status = 400;
    throw error;
  }
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    const error = new Error('Путь должен находиться в каталоге этой машины.');
    error.status = 400;
    throw error;
  }
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    const entryStats = await lstat(current);
    if (entryStats.isSymbolicLink()) {
      const error = new Error('Символические ссылки в хранилище восстановления не поддерживаются.');
      error.status = 400;
      throw error;
    }
  }
  return target;
}

async function listRecoveryEntries(relativePath) {
  const directory = await resolveRecoveryPath(relativePath);
  const directoryStats = await stat(directory);
  if (!directoryStats.isDirectory()) {
    const error = new Error('Выбранный путь не является каталогом.');
    error.status = 400;
    throw error;
  }
  const entries = await readdir(directory, { withFileTypes: true });
  const listed = await Promise.all(entries.map(async entry => {
    if (!entry.isDirectory() && !entry.isFile()) return null;
    const entryPath = path.join(directory, entry.name);
    const entryStats = await lstat(entryPath);
    if (entryStats.isSymbolicLink()) return null;
    return {
      name: entry.name,
      path: path.posix.join(relativePath.split(path.sep).join(path.posix.sep), entry.name),
      type: entry.isDirectory() ? 'directory' : 'file',
      size: entryStats.size,
      modifiedAt: entryStats.mtime.toISOString(),
    };
  }));
  return listed.filter(Boolean).sort((left, right) =>
    left.type !== right.type ? (left.type === 'directory' ? -1 : 1) : left.name.localeCompare(right.name, 'ru'),
  );
}

async function setRecoveryOwner(target, uid, gid) {
  const entryStats = await lstat(target);
  await lchown(target, uid, gid);
  if (!entryStats.isDirectory() || entryStats.isSymbolicLink()) return;
  for (const entry of await readdir(target)) {
    await setRecoveryOwner(path.join(target, entry), uid, gid);
  }
}

async function listLocalDirectories(requestedPath) {
  if (typeof requestedPath !== 'string' || !path.isAbsolute(requestedPath) ||
      requestedPath.length > 4096 || requestedPath.includes('\0')) {
    const error = new Error('Путь должен быть допустимым абсолютным путём.');
    error.status = 400;
    throw error;
  }
  const directoryPath = await realpath(path.resolve(requestedPath));
  if (!(await stat(directoryPath)).isDirectory()) {
    const error = new Error('Выбранный путь не является каталогом.');
    error.status = 400;
    throw error;
  }
  const entries = await readdir(directoryPath, { withFileTypes: true });
  const directories = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const entryPath = path.join(directoryPath, entry.name);
    let resolvedEntryPath = entryPath;
    if (entry.isSymbolicLink()) {
      try {
        resolvedEntryPath = await realpath(entryPath);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (!(await stat(resolvedEntryPath)).isDirectory()) continue;
    }
    directories.push({ name: entry.name, path: resolvedEntryPath });
  }
  directories.sort((left, right) => left.name.localeCompare(right.name, 'ru'));
  return { path: directoryPath, directories };
}

setInterval(() => {
  const now = new Date();
  const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
  for (const job of state.jobs) {
    if (scheduleIsDue(job, now) && !job.pendingDeletionApproval && scheduledRuns.get(job.id) !== minuteKey) {
      scheduledRuns.set(job.id, minuteKey);
      void runBackup(job.id, false, false).catch(error => addLog('error', error.message, job.name));
    }
  }
}, 15000).unref();

async function handleRequest(request, response) {
  const host = request.headers.host?.replace(/:\d+$/, '');
  const remoteAddress = request.socket.remoteAddress;
  const origin = request.headers.origin;
  const allowedOrigins = new Set([
    'http://localhost:8080',
    'http://127.0.0.1:8080',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
  ]);
  if (!['localhost', '127.0.0.1'].includes(host) ||
      (origin && !allowedOrigins.has(origin)) ||
      !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress)) {
    return sendJson(response, 403, { error: 'Доступ разрешён только с этого компьютера.' });
  }
  if (!isAuthorized(request)) {
    response.setHeader('WWW-Authenticate', 'Basic realm="Backup Manager"');
    return sendJson(response, 401, { error: 'Требуется авторизация.' });
  }

  const url = new URL(request.url, 'http://localhost');
  try {
    if (request.method === 'GET' && url.pathname === '/api/health') return sendJson(response, 200, { ready: true });
    if (request.method === 'GET' && url.pathname === '/api/diagnostics') {
      return sendJson(response, 200, await runSystemDiagnostics());
    }
    if (request.method === 'GET' && url.pathname === '/api/state') return sendJson(response, 200, publicState());
    if (request.method === 'GET' && url.pathname === '/api/updates') {
      return sendJson(response, 200, await checkForUpdate());
    }
    if (request.method === 'GET' && url.pathname === '/api/updates/status') {
      return sendJson(response, 200, await readUpdateStatus(dataDir));
    }
    if (request.method === 'POST' && url.pathname === '/api/updates/install') {
      if (process.getuid?.() !== 0) {
        const error = new Error('Для установки обновлений backend должен работать с правами root.');
        error.status = 403;
        throw error;
      }
      if (runningJobs.size > 0) {
        const error = new Error('Нельзя обновлять приложение, пока выполняются задания синхронизации.');
        error.status = 409;
        throw error;
      }
      if (updateInstallStarting) {
        const error = new Error('Установка обновления уже запускается.');
        error.status = 409;
        throw error;
      }
      updateInstallStarting = true;
      try {
        const currentUpdateStatus = await readUpdateStatus(dataDir);
        if (currentUpdateStatus.status === 'installing') {
          const error = new Error('Обновление уже устанавливается.');
          error.status = 409;
          throw error;
        }
        const update = await checkForUpdate();
        if (!update.updateAvailable) {
          const error = new Error('Установлена последняя доступная версия.');
          error.status = 409;
          throw error;
        }
        if (!update.canInstall) {
          const error = new Error(update.installUnavailableReason);
          error.status = 501;
          throw error;
        }
        const status = await startPackageUpdate(
          update,
          dataDir,
          path.join(serverDirectory, 'install-package-update.sh'),
        );
        return sendJson(response, 202, status);
      } finally {
        updateInstallStarting = false;
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/directories') {
      return sendJson(response, 200, await listLocalDirectories(url.searchParams.get('path')));
    }

    if (request.method === 'POST' && url.pathname === '/api/jobs') {
      const body = await readJson(request);
      const mode = validateJobMode(body.mode ?? 'sync');
      const job = {
        id: randomUUID(),
        name: requireString(body.name, 'название', 100),
        sourcePath: requireString(body.sourcePath, 'путь к каталогу', 1024),
        enabled: Boolean(body.enabled),
        schedule: validateSchedule(body.schedule),
        mode,
        size: '—',
        filesCount: 0,
        lastRun: null,
        lastStatus: 'never',
      };
      if (mode === 'history') job.historyRetention = validateRetention(body.historyRetention, 'снимков истории');
      if (mode === 'archive') job.archiveRetention = validateRetention(body.archiveRetention, 'архивов', 1);
      if (!path.isAbsolute(job.sourcePath)) {
        const error = new Error('Путь к исходному каталогу должен быть абсолютным.');
        error.status = 400;
        throw error;
      }
      state.jobs.push(job);
      await saveState();
      await addLog('info', `Добавлено задание «${job.name}».`);
      return sendJson(response, 201, job);
    }

    const jobRoute = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]+)$/i);
    if (jobRoute) {
      const job = state.jobs.find(item => item.id === jobRoute[1]);
      if (!job) return sendJson(response, 404, { error: 'Задание не найдено.' });
      if (request.method === 'PATCH') {
        if (runningJobs.has(job.id)) return sendJson(response, 409, { error: 'Нельзя редактировать задание во время выполнения.' });
        const body = await readJson(request);
        const mode = 'mode' in body ? validateJobMode(body.mode) : job.mode || 'sync';
        if ('enabled' in body) job.enabled = Boolean(body.enabled);
        if ('schedule' in body) job.schedule = validateSchedule(body.schedule);
        if ('name' in body) job.name = requireString(body.name, 'название', 100);
        if ('sourcePath' in body) {
          const sourcePath = requireString(body.sourcePath, 'путь к каталогу', 1024);
          if (!path.isAbsolute(sourcePath)) {
            const error = new Error('Путь к исходному каталогу должен быть абсолютным.');
            error.status = 400;
            throw error;
          }
          job.sourcePath = sourcePath;
        }
        job.mode = mode;
        if (mode === 'history' && ('historyRetention' in body || !job.historyRetention)) {
          job.historyRetention = validateRetention(body.historyRetention ?? job.historyRetention, 'снимков истории');
        } else if (mode !== 'history') {
          delete job.historyRetention;
        }
        if (mode === 'archive' && ('archiveRetention' in body || !job.archiveRetention)) {
          job.archiveRetention = validateRetention(body.archiveRetention ?? job.archiveRetention, 'архивов', 1);
        } else if (mode !== 'archive') {
          delete job.archiveRetention;
        }
        if (job.pendingDeletionApproval) {
          job.lastStatus = job.pendingDeletionApproval.previousStatus;
          delete job.pendingDeletionApproval;
        }
        await saveState();
        await addLog('info', `Обновлено задание «${job.name}».`);
        return sendJson(response, 200, job);
      }
      if (request.method === 'DELETE') {
        if (runningJobs.has(job.id)) return sendJson(response, 409, { error: 'Нельзя удалить задание во время выполнения.' });
        state.jobs = state.jobs.filter(item => item.id !== job.id);
        await saveState();
        await addLog('info', `Удалено задание «${job.name}».`);
        return sendJson(response, 200, { ok: true });
      }
    }

    const runRoute = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/run$/i);
    if (request.method === 'POST' && runRoute) {
      await runBackup(runRoute[1]);
      return sendJson(response, 202, { accepted: true });
    }

    const confirmDeletionRoute = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/confirm-deletion$/i);
    if (request.method === 'POST' && confirmDeletionRoute) {
      const job = state.jobs.find(item => item.id === confirmDeletionRoute[1]);
      if (!job) return sendJson(response, 404, { error: 'Задание не найдено.' });
      const body = await readJson(request);
      const pendingApproval = job.pendingDeletionApproval;
      if (!pendingApproval || body.token !== pendingApproval.token) {
        return sendJson(response, 409, { error: 'Подтверждение удаления устарело. Запустите проверку ещё раз.' });
      }
      await runBackup(job.id, false, true, pendingApproval);
      return sendJson(response, 202, { accepted: true });
    }

    const cancelDeletionRoute = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/cancel-deletion$/i);
    if (request.method === 'POST' && cancelDeletionRoute) {
      const job = state.jobs.find(item => item.id === cancelDeletionRoute[1]);
      if (!job) return sendJson(response, 404, { error: 'Задание не найдено.' });
      const body = await readJson(request);
      const pendingApproval = job.pendingDeletionApproval;
      if (!pendingApproval || body.token !== pendingApproval.token) {
        return sendJson(response, 409, { error: 'Подтверждение удаления устарело.' });
      }
      job.lastStatus = pendingApproval.previousStatus;
      delete job.pendingDeletionApproval;
      await saveState();
      await addLog('warning', 'Синхронизация отменена: пользователь отклонил массовое удаление.', job.name);
      return sendJson(response, 200, { accepted: true });
    }

    const dryRunRoute = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/dry-run$/i);
    if (request.method === 'POST' && dryRunRoute) {
      await runBackup(dryRunRoute[1], true);
      return sendJson(response, 202, { accepted: true });
    }

    const stopRoute = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]+)\/stop$/i);
    if (request.method === 'POST' && stopRoute) {
      const job = state.jobs.find(item => item.id === stopRoute[1]);
      if (!job) return sendJson(response, 404, { error: 'Задание не найдено.' });
      if (!runningJobs.has(job.id)) return sendJson(response, 409, { error: 'Задание не выполняется.' });
      cancelledJobs.add(job.id);
      const queuedIndex = pendingJobs.findIndex(item => item.jobId === job.id);
      if (queuedIndex !== -1) {
        pendingJobs.splice(queuedIndex, 1);
        cancelledJobs.delete(job.id);
        runningJobs.delete(job.id);
        job.lastStatus = 'cancelled';
        if (job.mode === 'history') {
          job.syncStatus = 'cancelled';
          job.historyStatus = 'not-run';
        }
        job.progress = null;
        job.progressMessage = undefined;
        await addLog('warning', 'Задание остановлено до начала передачи.', job.name);
      } else {
        activeProcesses.get(job.id)?.kill('SIGTERM');
      }
      await saveState();
      return sendJson(response, 202, { accepted: true });
    }

    if (request.method === 'GET' && url.pathname === '/api/recovery') {
      const relativePath = url.searchParams.get('path') || '';
      return sendJson(response, 200, { path: relativePath, entries: await listRecoveryEntries(relativePath) });
    }

    if (request.method === 'GET' && url.pathname === '/api/recovery/download') {
      const relativePath = url.searchParams.get('path') || '';
      const filePath = await resolveRecoveryPath(relativePath);
      const fileStats = await stat(filePath);
      if (!fileStats.isFile()) {
        const error = new Error('Скачать можно только файл.');
        error.status = 400;
        throw error;
      }
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': fileStats.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      createReadStream(filePath).pipe(response);
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/recovery/restore') {
      const body = await readJson(request);
      const source = await resolveRecoveryPath(body.path);
      const target = requireString(body.targetPath, 'каталог восстановления', 1024);
      if (!path.isAbsolute(target) || path.resolve(target) === path.parse(target).root) {
        const error = new Error('Каталог восстановления должен быть абсолютным путём, отличным от корня.');
        error.status = 400;
        throw error;
      }
      assertSeparatePaths(path.resolve(target), path.resolve(state.smbConfig.mountPoint));
      const targetParent = path.dirname(path.resolve(target));
      const sourceStats = await stat(source);
      if (!sourceStats.isFile() && !sourceStats.isDirectory()) {
        const error = new Error('Выбранный объект нельзя восстановить.');
        error.status = 400;
        throw error;
      }
      await mkdir(target, { recursive: true });
      if (await realpath(target) !== path.resolve(target)) {
        const error = new Error('Каталог восстановления не должен проходить через символическую ссылку.');
        error.status = 400;
        throw error;
      }
      const targetParentStats = await stat(targetParent);
      if ((await readdir(target)).length > 0) {
        const error = new Error('Каталог восстановления должен быть пустым, чтобы избежать перезаписи файлов.');
        error.status = 409;
        throw error;
      }
      if (sourceStats.isFile() && source.endsWith('.tar.gz')) {
        await runCommand('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', source, '-C', target]);
      } else {
        const args = ['-a', '--no-links', '--no-devices', '--no-specials', '--one-file-system'];
        args.push(sourceStats.isDirectory() ? `${source}${path.sep}` : source, `${target}${path.sep}`);
        try {
          await runRsync(args, { source, destination: target });
        } catch (error) {
          await addLog('error', `Ошибка восстановления rsync: ${error.message}`);
          throw error;
        }
      }
      if (process.getuid?.() === 0) {
        await setRecoveryOwner(target, targetParentStats.uid, targetParentStats.gid);
      }
      await addLog('success', `Данные восстановлены в ${target}.`);
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'PUT' && url.pathname === '/api/smb') {
      const body = await readJson(request);
      const config = validateSmbConfig(body);
      if (!config.password) config.password = state.smbConfig.password;
      state.smbConfig = config;
      await saveState();
      await addLog('info', 'Сохранены настройки SMB-подключения.');
      return sendJson(response, 200, publicState().smbConfig);
    }

    if (request.method === 'POST' && url.pathname === '/api/smb/test') {
      await testSmbConnection();
      state.smbConfig.connected = true;
      await saveState();
      await addLog('success', 'SMB-подключение проверено.');
      return sendJson(response, 200, { connected: true });
    }

    if (request.method === 'GET' && url.pathname === '/api/smb/space') {
      const space = await readMountedSmbSpace();
      if (!space.available) return sendJson(response, 200, { available: false });
      return sendJson(response, 200, {
        available: true,
        totalBytes: space.totalBytes,
        usedBytes: space.usedBytes,
        freeBytes: space.freeBytes,
        machineName: space.machineName,
        machineUsedBytes: space.machineUsedBytes,
      });
    }

    if (request.method === 'PUT' && url.pathname === '/api/settings') {
      const body = await readJson(request);
      const requestedExcludePatterns = body.excludePatterns === undefined
        ? defaultExcludePatterns
        : body.excludePatterns;
      if (!Array.isArray(requestedExcludePatterns) || requestedExcludePatterns.length > 100 ||
          requestedExcludePatterns.some(pattern =>
            typeof pattern !== 'string' || pattern.length > 500 || /[\r\n\0]/.test(pattern))) {
        const error = new Error('Маски исключения должны быть строками до 500 символов; допускается не более 100 масок.');
        error.status = 400;
        throw error;
      }
      const settings = {
        compression: Boolean(body.compression),
        deleteExtra: Boolean(body.deleteExtra),
        verbose: Boolean(body.verbose),
        inPlace: Boolean(body.inPlace),
        deleteDelay: Boolean(body.deleteDelay),
        excludeLargeFiles: Boolean(body.excludeLargeFiles),
        maxFileSizeMB: body.maxFileSizeMB === undefined ? 50 : Number(body.maxFileSizeMB),
        excludePatterns: requestedExcludePatterns.map(pattern => pattern.trim()).filter(Boolean),
        bandwidthLimit: Number(body.bandwidthLimit),
        retries: Number(body.retries),
        notifyEmail: typeof body.notifyEmail === 'string' ? body.notifyEmail.trim() : '',
        notifyOnError: Boolean(body.notifyOnError),
        notifyOnSuccess: Boolean(body.notifyOnSuccess),
        logRetention: Number(body.logRetention),
        parallelJobs: Number(body.parallelJobs),
      };
      if (      !Number.isSafeInteger(settings.bandwidthLimit) || settings.bandwidthLimit < 0 || settings.bandwidthLimit > 1000000 ||
          !Number.isInteger(settings.retries) || settings.retries < 1 || settings.retries > 10 ||
      !Number.isInteger(settings.maxFileSizeMB) || settings.maxFileSizeMB < 1 || settings.maxFileSizeMB > 1000000 ||
      !Number.isInteger(settings.logRetention) || settings.logRetention < 1 || settings.logRetention > 3650 ||
          !Number.isInteger(settings.parallelJobs) || settings.parallelJobs !== 1) {
        const error = new Error('Проверьте ограничения скорости, количество попыток и срок хранения журналов.');
        error.status = 400;
        throw error;
      }
      state.settings = settings;
      for (const job of state.jobs) {
        if (!job.pendingDeletionApproval) continue;
        job.lastStatus = job.pendingDeletionApproval.previousStatus;
        delete job.pendingDeletionApproval;
      }
      await saveState();
      await addLog('info', 'Сохранены общие настройки.');
      return sendJson(response, 200, state.settings);
    }

    return sendJson(response, 404, { error: 'API-метод не найден.' });
  } catch (error) {
    const status = error.status || (error.code === 'ENOENT' ? 503 : 500);
    if (status >= 500) console.error(error);
    return sendJson(response, status, { error: error.message || 'Внутренняя ошибка backend.' });
  }
}

const port = Number(process.env.BACKUP_MANAGER_PORT || 3001);
const host = process.env.BACKUP_MANAGER_HOST || '127.0.0.1';
const server = createServer((request, response) => void handleRequest(request, response));
server.listen(port, host, () => console.log(`Backup Manager API listens on http://${host}:${port}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
