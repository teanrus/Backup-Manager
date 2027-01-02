import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { access, chmod, lchown, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkForUpdate, preparePackageUpdate, readUpdateStatus } from './updater.js';
import { loadSmtpTransporter } from './smtp.js';
import { validateUsbVolumeLabel } from './usb-format.js';
import { sendWebhookRequest, validateWebhookUrl } from './webhook.js';

const { transporter: nodemailer, unavailableReason: smtpUnavailableReason } = await loadSmtpTransporter();
const dataDir = path.resolve(process.env.BACKUP_MANAGER_DATA_DIR || path.join(os.homedir(), '.backup-manager'));
const statePath = path.join(dataDir, 'state.json');
const serverDirectory = path.dirname(fileURLToPath(import.meta.url));
const apiTokenPath = process.env.BACKUP_MANAGER_API_TOKEN_FILE;
const maxRequestBytes = 1024 * 1024;
const massDeletionThresholdPercent = 20;
const maxDeletionPreviewItems = 1000;
const machineUsageCacheTtlMs = 300_000;
const statusEntryTtlMs = 24 * 60 * 60 * 1000;
const statusEntryLimit = 100;
const stateSchemaVersion = 3;
const requiredCifsOptions = ['iocharset=utf8', 'file_mode=0700', 'dir_mode=0700'];
const directCopyExcludedDirectories = new Set(['.cache', 'cache', 'Cache', 'lost+found']);
const directCopyExcludedSuffixes = ['.tmp', '.temp', '.part'];
const directCopyExcludeArgs = [
  '--exclude=.cache/',
  '--exclude=.cache/**',
  '--exclude=cache/',
  '--exclude=Cache/',
  ...directCopyExcludedSuffixes.map(suffix => `--exclude=*${suffix}`),
  '--exclude=lost+found/',
];
const usbFilesystemsWithPosixMetadata = new Set(['ext2', 'ext3', 'ext4', 'btrfs', 'xfs', 'f2fs']);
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

function escapeRsyncAbsolutePattern(directory) {
  return `/${directory.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/***`;
}

function secretBackupExcludeArgs() {
  const directories = new Set([
    dataDir,
    path.dirname(serverDirectory),
    '/etc/backup-manager',
  ]);
  return [...directories]
    .filter(directory => path.isAbsolute(directory))
    .map(directory => `--exclude=${escapeRsyncAbsolutePattern(directory)}`);
}

function isSensitiveBackupSource(sourcePath) {
  const normalized = path.resolve(sourcePath);
  return normalized === '/' ||
    normalized === '/etc' ||
    normalized === '/lib' ||
    normalized === '/usr/lib' ||
    normalized.startsWith('/var/lib/backup-manager');
}
const runningJobs = new Set();
const activeProcesses = new Map();
const cancelledJobs = new Set();
const scheduledRuns = new Map();
const destinationLocks = new Set();
const pendingJobs = [];
class BoundedStatusMap extends Map {
  set(id, value) {
    super.set(id, { ...value, id, updatedAt: Date.now() });
    const now = Date.now();
    for (const [entryId, entry] of this) {
      if (now - entry.updatedAt > statusEntryTtlMs) this.delete(entryId);
    }
    while (this.size > statusEntryLimit) {
      const oldestId = [...this.entries()]
        .sort((left, right) => left[1].updatedAt - right[1].updatedAt)[0]?.[0];
      if (!oldestId) break;
      this.delete(oldestId);
    }
    return this;
  }
}

const recoveryDeletionStatuses = new BoundedStatusMap();
let machineUsageCache = null;
let processingQueue = false;
let updateInstallStarting = false;

setInterval(() => {
  const now = Date.now();
  for (const statusMap of [directCopyStatuses, recoveryDeletionStatuses]) {
    for (const [id, entry] of statusMap) {
      if (!entry.updatedAt || now - entry.updatedAt > statusEntryTtlMs) statusMap.delete(id);
    }
  }
}, 60 * 60 * 1000).unref();

setInterval(() => void cleanupTemporaryFiles(), 60 * 60 * 1000).unref();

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
    notifyLevel: 'warnings_errors',
    smtpEnabled: false,
    smtpHost: '',
    smtpPort: 587,
    smtpSecure: false,
    smtpUsername: '',
    smtpPassword: '',
    webhookEnabled: false,
    webhookUrl: '',
    webhookSecret: '',
    webhookAllowPrivateNetwork: false,
    hookEnabled: false,
    hookScriptPath: '',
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
    if (!['all', 'warnings_errors', 'errors_only'].includes(saved.settings?.notifyLevel)) {
      loadedState.settings.notifyLevel = saved.settings?.notifyOnSuccess
        ? 'all'
        : saved.settings?.notifyOnError === false
          ? 'errors_only'
          : 'warnings_errors';
      stateNeedsMigration = true;
    }
    if (typeof saved.settings?.smtpEnabled !== 'boolean') {
      loadedState.settings.smtpEnabled = Boolean(saved.settings?.notifyEmail && saved.settings?.smtpHost);
      stateNeedsMigration = true;
    }
    if (typeof saved.settings?.webhookEnabled !== 'boolean') {
      loadedState.settings.webhookEnabled = false;
      stateNeedsMigration = true;
    }
    if (typeof saved.settings?.webhookAllowPrivateNetwork !== 'boolean') {
      loadedState.settings.webhookAllowPrivateNetwork = false;
      stateNeedsMigration = true;
    }
    if (typeof saved.settings?.hookEnabled !== 'boolean') {
      loadedState.settings.hookEnabled = false;
      stateNeedsMigration = true;
    }
    delete loadedState.settings.notifyOnError;
    delete loadedState.settings.notifyOnSuccess;
    const verificationStatuses = ['not-run', 'running', 'success', 'error'];
    for (const job of loadedState.jobs) {
      if (!verificationStatuses.includes(job.verificationStatus)) {
        job.verificationStatus = 'not-run';
        stateNeedsMigration = true;
      }
    }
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
            verificationStatus: 'not-run',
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
  if (job.verificationStatus === 'running') {
    job.verificationStatus = 'error';
    stateNeedsMigration = true;
  }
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

async function cleanupTemporaryFiles() {
  try {
    await mkdir(dataDir, { recursive: true });
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const entry of await readdir(dataDir, { withFileTypes: true })) {
      if (!entry.name.startsWith('package-update-') && !entry.name.endsWith('.tmp')) continue;
      const entryPath = path.join(dataDir, entry.name);
      try {
        const entryStats = await stat(entryPath);
        if (entryStats.mtimeMs < cutoff) {
          await rm(entryPath, { recursive: entry.isDirectory(), force: true });
        }
      } catch (error) {
        if (error.code !== 'ENOENT') console.error(`Failed to clean temporary data ${entryPath}:`, error);
      }
    }
  } catch (error) {
    console.error('Failed to clean temporary application data:', error);
  }
}

await cleanupTemporaryFiles();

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
    settings: {
      ...state.settings,
      smtpPassword: '',
      webhookSecret: '',
      webhookSecretConfigured: Boolean(state.settings.webhookSecret),
      smtpPasswordConfigured: Boolean(state.settings.smtpPassword),
      smtpAvailable: Boolean(nodemailer),
      smtpUnavailableReason,
    },
    backend: {
      platform: process.platform,
      canRunBackups: process.platform === 'linux',
    },
  };
}

async function persistLog(level, message, jobName) {
  const entry = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    level,
    message,
    jobName,
  };
  state.logs.unshift(entry);
  const retentionStart = Date.now() - state.settings.logRetention * 24 * 60 * 60 * 1000;
  state.logs = state.logs.filter(log => {
    const timestamp = Date.parse(log.timestamp);
    return Number.isNaN(timestamp) || timestamp >= retentionStart;
  }).slice(0, 1000);
  await saveState();
  return entry;
}

function notificationMatches(level, message, jobName) {
  const isStandaloneOperationResult = /^(?:Резервная копия (?:по SSH|на USB) завершена:|Ошибка резервной копии (?:по SSH|на USB):|Данные восстановлены в |Тестовое восстановление прошло успешно:|Ошибка (?:тестового )?восстановления:)/.test(message);
  const isOperationResult = Boolean(jobName) || isStandaloneOperationResult;
  if (!isOperationResult || !['success', 'warning', 'error'].includes(level)) return false;
  const notifyLevel = state.settings.notifyLevel;
  return notifyLevel === 'all' ||
    (notifyLevel === 'warnings_errors' && ['warning', 'error'].includes(level)) ||
    (notifyLevel === 'errors_only' && level === 'error');
}

function sanitizeNotificationError(message, settings) {
  let safeMessage = message || 'Неизвестная ошибка.';
  for (const secret of [settings.smtpPassword, settings.webhookSecret]) {
    if (secret) safeMessage = safeMessage.replaceAll(secret, '[секрет скрыт]');
  }
  return safeMessage;
}

function formatOperationNotification(level, message, jobName, timestamp) {
  const job = jobName ? state.jobs.find(item => item.name === jobName) : null;
  const statusLabels = { success: 'Успешно', warning: 'Предупреждение', error: 'Ошибка' };
  const jobTypes = {
    sync: 'Синхронизация',
    history: 'Синхронизация с историей',
    archive: 'Архивное резервирование',
  };
  const operationName = jobName || (
    message.startsWith('Ошибка тестового восстановления:') || message.startsWith('Тестовое восстановление прошло успешно:')
      ? 'Проверка пригодности резервной копии'
      : message.startsWith('Ошибка восстановления:') || message.startsWith('Данные восстановлены в ')
        ? 'Восстановление данных'
        : message.startsWith('Резервная копия по SSH') || message.startsWith('Ошибка резервной копии по SSH:')
          ? 'Резервная копия по SSH'
          : 'Резервная копия на USB'
  );
  const executionTime = new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(timestamp));
  const details = [
    `Дата и время выполнения: ${executionTime}`,
    `Имя машины: ${os.hostname()}`,
    `Задание: ${job?.name || operationName}`,
    `Состав: ${job?.sourcePath || 'см. запись журнала ниже'}`,
    `Тип задания: ${job ? jobTypes[job.mode] || job.mode : operationName}`,
    `Статус из журнала: ${statusLabels[level] || level} (${level})`,
    '',
    'Запись журнала:',
    message,
  ];
  return {
    subject: `${os.hostname()} — ${job?.name || operationName} — ${statusLabels[level] || level}`,
    text: details.join('\n'),
  };
}

async function sendEmailNotification(subject, text) {
  if (!nodemailer) {
    const error = new Error(smtpUnavailableReason);
    error.status = 501;
    throw error;
  }
  const settings = state.settings;
  if (!settings.smtpEnabled) throw new Error('Канал SMTP отключён.');
  if (!settings.notifyEmail || !settings.smtpHost) {
    throw new Error('Укажите адрес получателя и SMTP-сервер в настройках.');
  }
  if (settings.smtpUsername && !settings.smtpPassword) {
    throw new Error('Для SMTP-пользователя не настроен пароль.');
  }
  const transport = nodemailer.createTransport({
    host: settings.smtpHost,
    port: settings.smtpPort,
    secure: settings.smtpSecure,
    ...(settings.smtpUsername ? { auth: { user: settings.smtpUsername, pass: settings.smtpPassword } } : {}),
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
  try {
    await transport.sendMail({
      from: settings.notifyEmail,
      to: settings.notifyEmail,
      subject: `[Backup Manager] ${subject}`,
      text,
    });
  } finally {
    transport.close();
  }
}

async function sendWebhookNotification(level, message, jobName, subject, text, timestamp) {
  const settings = state.settings;
  if (!settings.webhookEnabled) throw new Error('Канал Webhook отключён.');
  if (!settings.webhookUrl) throw new Error('Укажите адрес Webhook.');
  const payload = {
    source: 'backup-manager',
    hostname: os.hostname(),
    timestamp,
    level,
    status: level,
    message,
    jobName: jobName || null,
    subject,
    text,
  };
  await sendWebhookRequest({
    url: settings.webhookUrl,
    secret: settings.webhookSecret,
    allowPrivateNetwork: settings.webhookAllowPrivateNetwork,
    payload,
  });
}

async function sendHookNotification(level, message, jobName, subject, text, timestamp) {
  const settings = state.settings;
  if (!settings.hookEnabled) throw new Error('Локальный hook-скрипт отключён.');
  if (!settings.hookScriptPath || !path.isAbsolute(settings.hookScriptPath)) {
    throw new Error('Укажите абсолютный путь к локальному hook-скрипту.');
  }
  let scriptInfo;
  try {
    scriptInfo = await stat(settings.hookScriptPath);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Локальный hook-скрипт не найден: ${settings.hookScriptPath}. Укажите путь к исполняемому файлу, а не к файлу журнала.`);
    }
    throw new Error(`Не удалось открыть локальный hook-скрипт ${settings.hookScriptPath}: ${error.message}`);
  }
  if (!scriptInfo.isFile()) {
    throw new Error(`Локальный hook должен быть исполняемым файлом, а не каталогом или другим объектом: ${settings.hookScriptPath}`);
  }
  try {
    await access(settings.hookScriptPath, constants.X_OK);
  } catch {
    throw new Error(`Локальный hook-скрипт не исполняется для пользователя службы: ${settings.hookScriptPath}`);
  }
  const payload = JSON.stringify({
    source: 'backup-manager',
    hostname: os.hostname(),
    timestamp,
    level,
    status: level,
    message,
    jobName: jobName || null,
    subject,
    text,
  });
  await new Promise((resolve, reject) => {
    const child = spawn(settings.hookScriptPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        BACKUP_MANAGER_LEVEL: level,
        BACKUP_MANAGER_JOB_NAME: jobName || '',
        BACKUP_MANAGER_HOSTNAME: os.hostname(),
      },
    });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.stdout.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.once('error', error => {
      clearTimeout(timeout);
      if (error.code === 'ENOENT') {
        reject(new Error(`Не удалось запустить локальный hook-скрипт ${settings.hookScriptPath}: файл не найден или указанный в shebang интерпретатор отсутствует.`));
      } else {
        reject(error);
      }
    });
    child.once('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Hook-скрипт завершился с кодом ${code}${stderr.trim() ? `: ${stderr.trim()}` : '.'}`));
    });
    child.stdin.end(payload);
  });
}

async function addLog(level, message, jobName) {
  const entry = await persistLog(level, message, jobName);
  if (!notificationMatches(level, message, jobName)) return;
  const settings = state.settings;
  if (!settings.smtpEnabled && !settings.webhookEnabled && !settings.hookEnabled) return;
  const notification = formatOperationNotification(level, message, jobName, entry.timestamp);
  const deliveries = [];
  if (settings.smtpEnabled) {
    deliveries.push(
      settings.notifyEmail && settings.smtpHost
        ? sendEmailNotification(notification.subject, notification.text)
          .catch(error => persistLog('warning', `Не удалось отправить email-уведомление: ${sanitizeNotificationError(error.message, settings)}`, jobName)
            .catch(logError => console.error('Failed to record email notification error:', logError)))
        : Promise.resolve(),
    );
  }
  if (settings.webhookEnabled) {
    deliveries.push(
      sendWebhookNotification(level, message, jobName, notification.subject, notification.text, entry.timestamp)
        .catch(error => persistLog('warning', `Не удалось отправить webhook-уведомление: ${sanitizeNotificationError(error.message, settings)}`, jobName)
          .catch(logError => console.error('Failed to record webhook notification error:', logError))),
    );
  }
  if (settings.hookEnabled) {
    deliveries.push(
      sendHookNotification(level, message, jobName, notification.subject, notification.text, entry.timestamp)
        .catch(error => persistLog('warning', `Не удалось выполнить локальный hook-уведомлений: ${sanitizeNotificationError(error.message, settings)}`, jobName)
          .catch(logError => console.error('Failed to record hook notification error:', logError))),
    );
  }
  void Promise.allSettled(deliveries);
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
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'sha256-SCqUidyzCkKE+KM9h/mBgw2mIhW+HqNDcXCEmLN/cRI=' 'sha256-bJoldsjwA8UM+U6fF73OlsbdkmBuAFYHSNAHJI6kRWM='; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; img-src 'self' data:; font-src 'self' data: https://cdnjs.cloudflare.com; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
  });
  response.end(JSON.stringify(body));
}

function isAuthorized(request) {
  if (!apiTokenPath) return true;
  const expected = Buffer.from(`backup:${apiToken}`).toString('base64');
  const supplied = request.headers.authorization?.match(/^Basic ([A-Za-z0-9+/=]+)$/)?.[1];
  if (!supplied) return false;
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length &&
    timingSafeEqual(suppliedBytes, expectedBytes);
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

function validateRetentionDays(value, field, fallback = 0) {
  const days = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(days) || days < 0 || days > 3650) {
    const error = new Error(`Срок хранения ${field} должен быть целым числом от 0 до 3650 дней.`);
    error.status = 400;
    throw error;
  }
  return days;
}

function normalizeSettings(body, { preserveSmtpPassword = true } = {}) {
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
  const smtpHost = typeof body.smtpHost === 'string' ? body.smtpHost.trim() : '';
  const smtpUsername = typeof body.smtpUsername === 'string' ? body.smtpUsername.trim() : '';
  const submittedSmtpPassword = typeof body.smtpPassword === 'string' ? body.smtpPassword : '';
  const notifyEmail = typeof body.notifyEmail === 'string' ? body.notifyEmail.trim() : '';
  const webhookUrl = typeof body.webhookUrl === 'string' ? body.webhookUrl.trim() : '';
  const submittedWebhookSecret = typeof body.webhookSecret === 'string' ? body.webhookSecret : '';
  const hookScriptPath = typeof body.hookScriptPath === 'string' ? body.hookScriptPath.trim() : '';
  if (body.notifyLevel !== undefined && !['all', 'warnings_errors', 'errors_only'].includes(body.notifyLevel)) {
    const error = new Error('Выберите режим email-уведомлений.');
    error.status = 400;
    throw error;
  }
  if (body.smtpSecure !== undefined && typeof body.smtpSecure !== 'boolean') {
    const error = new Error('Параметр защищённого SMTP-соединения должен быть логическим значением.');
    error.status = 400;
    throw error;
  }
  const notifyLevel = ['all', 'warnings_errors', 'errors_only'].includes(body.notifyLevel)
    ? body.notifyLevel
    : body.notifyOnSuccess
      ? 'all'
      : body.notifyOnError === false
        ? 'errors_only'
        : 'warnings_errors';
  for (const [field, label] of [
    ['smtpEnabled', 'SMTP'],
    ['webhookEnabled', 'Webhook'],
    ['webhookAllowPrivateNetwork', 'разрешения частной сети для Webhook'],
    ['hookEnabled', 'локального hook'],
  ]) {
    if (body[field] !== undefined && typeof body[field] !== 'boolean') {
      const error = new Error(`Параметр включения канала ${label} должен быть логическим значением.`);
      error.status = 400;
      throw error;
    }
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
    notifyEmail,
    notifyLevel,
    smtpEnabled: body.smtpEnabled === undefined
      ? Boolean(notifyEmail && typeof body.smtpHost === 'string' && body.smtpHost.trim())
      : Boolean(body.smtpEnabled),
    smtpHost,
    smtpPort: Number(body.smtpPort ?? 587),
    smtpSecure: Boolean(body.smtpSecure),
    smtpUsername,
    smtpPassword: !smtpUsername
      ? ''
      : submittedSmtpPassword || (
        preserveSmtpPassword && smtpUsername === state.settings.smtpUsername
          ? state.settings.smtpPassword
          : ''
      ),
    webhookEnabled: Boolean(body.webhookEnabled),
    webhookUrl,
    webhookSecret: submittedWebhookSecret || (
      preserveSmtpPassword && webhookUrl === state.settings.webhookUrl
        ? (state.settings.webhookSecret || '')
        : ''
    ),
    webhookAllowPrivateNetwork: Boolean(body.webhookAllowPrivateNetwork),
    hookEnabled: Boolean(body.hookEnabled),
    hookScriptPath,
    logRetention: Number(body.logRetention),
    parallelJobs: Number(body.parallelJobs),
  };
  if (notifyEmail && (notifyEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(notifyEmail))) {
    const error = new Error('Укажите корректный email-адрес получателя уведомлений.');
    error.status = 400;
    throw error;
  }
  if (smtpHost.length > 253 || /[\s\r\n/]/.test(smtpHost) ||
      smtpUsername.length > 256 || /[\r\n]/.test(smtpUsername) ||
      submittedSmtpPassword.length > 1024 || /[\r\n]/.test(submittedSmtpPassword) ||
      webhookUrl.length > 2048 || /[\r\n\0]/.test(webhookUrl) ||
      submittedWebhookSecret.length > 1024 || /[\r\n\0]/.test(submittedWebhookSecret) ||
      hookScriptPath.length > 4096 || /[\r\n\0]/.test(hookScriptPath) ||
      !Number.isInteger(settings.smtpPort) || settings.smtpPort < 1 || settings.smtpPort > 65535 ||
      !['all', 'warnings_errors', 'errors_only'].includes(settings.notifyLevel) ||
      !Number.isSafeInteger(settings.bandwidthLimit) || settings.bandwidthLimit < 0 || settings.bandwidthLimit > 1000000 ||
      !Number.isInteger(settings.retries) || settings.retries < 1 || settings.retries > 10 ||
      !Number.isInteger(settings.maxFileSizeMB) || settings.maxFileSizeMB < 1 || settings.maxFileSizeMB > 1000000 ||
      !Number.isInteger(settings.logRetention) || settings.logRetention < 1 || settings.logRetention > 3650 ||
      !Number.isInteger(settings.parallelJobs) || settings.parallelJobs !== 1) {
    const error = new Error('Проверьте SMTP-параметры, ограничение скорости, количество попыток и срок хранения журналов.');
    error.status = 400;
    throw error;
  }
  if (settings.webhookEnabled) {
    try {
      validateWebhookUrl(settings.webhookUrl, settings.webhookAllowPrivateNetwork);
    } catch (validationError) {
      const error = new Error(validationError.message);
      error.status = 400;
      error.cause = validationError;
      throw error;
    }
  }
  if (settings.hookEnabled && !path.isAbsolute(settings.hookScriptPath)) {
    const error = new Error('Путь к локальному hook-скрипту должен быть абсолютным.');
    error.status = 400;
    throw error;
  }
  return settings;
}

function runCommand(command, args, options = {}) {
  const { onStdout, onStdoutBytes, onStderr, jobId, input, ...spawnOptions } = options;
  if (jobId && cancelledJobs.has(jobId)) return Promise.reject(new Error('Задание остановлено.'));
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        LC_ALL: command === 'rsync' ? 'C.UTF-8' : 'C',
        ...(command === 'rsync' ? { LANG: 'C.UTF-8' } : {}),
      },
      ...spawnOptions,
    });
    if (input !== undefined) child.stdin.end(input);
    if (jobId) activeProcesses.set(jobId, child);
    let stdout = '';
    let stderr = '';
    let rsyncStderrHead = '';
    const appendOutput = (current, chunk) => `${current}${chunk.toString()}`.slice(-100_000);
    const appendHead = (current, chunk) => {
      const next = `${current}${chunk.toString()}`;
      return next.length <= 100_000 ? next : next.slice(0, 100_000);
    };
    child.stdout.on('data', chunk => {
      stdout = appendOutput(stdout, chunk);
      onStdoutBytes?.(chunk.length);
      onStdout?.(chunk.toString());
    });
    child.stderr.on('data', chunk => {
      stderr = appendOutput(stderr, chunk);
      if (command === 'rsync') rsyncStderrHead = appendHead(rsyncStderrHead, chunk);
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
      let details = stderr.trim() || 'Команда не сообщила подробностей в stderr.';
      if (command === 'rsync' && rsyncStderrHead.trim()) {
        const head = rsyncStderrHead.trim();
        const tail = stderr.trim();
        details = head === tail ? head : `${head}\n[... вывод ограничен ...]\n${tail}`;
      }
      const explanation = command === 'rsync' && code === 23
        ? 'Код 23 rsync: частичная передача из-за ошибки; ниже приведён исходный stderr.\n'
        : '';
      const commandError = new Error(`${status}:\n${explanation}${details}`);
      commandError.command = command;
      commandError.args = [...args];
      commandError.exitCode = code;
      commandError.signal = signal;
      commandError.stderr = command === 'rsync' && rsyncStderrHead.trim()
        ? (rsyncStderrHead.trim() === stderr.trim()
          ? stderr
          : `${rsyncStderrHead.trim()}\n[... вывод ограничен ...]\n${stderr.trim()}`)
        : stderr;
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

async function verifyRsyncCopy(args, { jobId, source, destination }) {
  const options = args.slice(0, -2).filter(argument =>
    !['--info=progress2', '--stats', '-v'].includes(argument));
  const verificationArgs = [
    ...options,
    '--checksum',
    '--dry-run',
    '--itemize-changes',
    '--out-format=%i %n%L',
    '--no-perms',
    '--no-owner',
    '--no-group',
    '--no-times',
    '--no-acls',
    '--no-xattrs',
    ...args.slice(-2),
  ];
  const output = await runRsync(verificationArgs, { jobId, source, destination });
  const differences = output.split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^skipping non-regular file ".+"$/.test(line));
  if (differences.length > 0) {
    const sample = differences.slice(0, 5).join(', ');
    const remainder = differences.length > 5 ? ` и ещё ${differences.length - 5}` : '';
    throw new Error(
      `Проверка целостности не пройдена: rsync обнаружил ${differences.length} различий. ${sample}${remainder}`,
    );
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

function assertUniqueJobName(name, excludeId = null) {
  const normalizedName = safeDirectoryName(name).toLocaleLowerCase();
  const conflicting = state.jobs.find(job =>
    job.id !== excludeId &&
    safeDirectoryName(job.name).toLocaleLowerCase() === normalizedName,
  );
  if (conflicting) {
    const error = new Error(`Название задания приводит к тому же каталогу, что и «${conflicting.name}». Выберите другое название.`);
    error.status = 409;
    throw error;
  }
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
      try {
        await testSmbConnection();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/Could not determine network interfaces/i.test(message)) {
          return diagnosticResult(
            'smb-access',
            'Доступность SMB',
            'warning',
            'Локальный smbclient не смог определить сетевые интерфейсы; доступность SMB этим способом не подтверждена. Задания подключают ресурс отдельно через CIFS.',
            message,
          );
        }
        throw error;
      }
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
    if (!dryRun) job.verificationStatus = 'not-run';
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

async function createArchive(destination, archiveDirectory, archivePrefix, retention, retentionDays, jobId, onVerify) {
  await mkdir(archiveDirectory, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archivePath = path.join(archiveDirectory, `${archivePrefix}-${timestamp}.tar.gz`);
  const temporaryArchivePath = `${archivePath}.${randomUUID()}.tmp`;
  try {
    await runCommand('tar', ['-czf', temporaryArchivePath, '-C', destination, '.'], { jobId });
    await onVerify?.();
    await runCommand('tar', ['-tzf', temporaryArchivePath], { jobId });
    await runCommand('tar', ['--compare', '--file', temporaryArchivePath, '-C', destination], { jobId });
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
  const ageCutoff = retentionDays > 0 ? Date.now() - retentionDays * 24 * 60 * 60 * 1000 : 0;
  const kept = [];
  for (const archive of archives) {
    const archivePath = path.join(archiveDirectory, archive.name);
    const expired = ageCutoff > 0 && (await stat(archivePath)).mtimeMs < ageCutoff;
    if (expired || kept.length >= retention) await unlink(archivePath);
    else kept.push(archive);
  }
  return { skipped: false };
}

async function createArchiveWithRetry(destination, archiveDirectory, archivePrefix, retention, retentionDays, jobId, jobName, onVerify) {
  const maxAttempts = 3;
  let result;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    result = await createArchive(destination, archiveDirectory, archivePrefix, retention, retentionDays, jobId, onVerify);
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

function getRsyncStatBytes(output, label) {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const value = output.match(new RegExp(`${escapedLabel}:\\s*([\\d,]+) bytes`, 'i'))?.[1];
  return value === undefined ? null : Number(value.replaceAll(',', ''));
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ', 'ПБ'];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

async function buildStorageEstimate(transferredBytes, versionBytes, additionalBytes) {
  let freeBytes = null;
  let capacityError;
  try {
    const space = await readMountedSmbSpace();
    if (space.available) freeBytes = space.freeBytes;
    else capacityError = space.message;
  } catch (error) {
    capacityError = error.message;
  }
  return {
    transferredBytes,
    versionBytes,
    additionalBytes,
    freeBytes,
    remainingBytes: freeBytes === null || additionalBytes === null ? null : freeBytes - additionalBytes,
    ...(capacityError ? { capacityError } : {}),
    calculatedAt: new Date().toISOString(),
  };
}

function storageEstimateMessage(estimate) {
  const transferred = estimate.transferredBytes === null
    ? 'объём передачи не определён'
    : `передача около ${formatBytes(estimate.transferredBytes)}`;
  const additional = estimate.additionalBytes === null
    ? 'дополнительное место не определено'
    : `дополнительно потребуется около ${formatBytes(estimate.additionalBytes)}`;
  const capacity = estimate.freeBytes === null
    ? estimate.capacityError || 'свободное место определить не удалось'
    : `свободно ${formatBytes(estimate.freeBytes)}`;
  const remaining = estimate.remainingBytes !== null && estimate.remainingBytes < 0
    ? ' — возможна нехватка места'
    : '';
  return `Оценка места: ${transferred}; ${additional}; ${capacity}${remaining}.`;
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
        const sourceEstimate = await calculateSourceSize([sourcePath]);
        const archiveBytes = Math.ceil(sourceEstimate.bytes * 0.6);
        job.storageEstimate = await buildStorageEstimate(0, archiveBytes, archiveBytes);
        job.lastStatus = previousStatus;
        await saveState();
        const estimateLevel = job.storageEstimate.remainingBytes !== null && job.storageEstimate.remainingBytes < 0
          ? 'warning'
          : 'success';
        await addLog(estimateLevel, `Проверка архивного задания завершена без сохранения архива. ${storageEstimateMessage(job.storageEstimate)}`, job.name);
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
        job.archiveRetentionDays ?? 0,
        jobId,
        job.name,
        async () => {
          job.verificationStatus = 'running';
          job.progressMessage = 'Проверка целостности архива…';
          await saveState();
        },
      );
      job.verificationStatus = archiveResult.skipped ? 'error' : 'success';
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
        await addLog('success', 'Архивное резервирование завершено. Проверка целостности пройдена.', job.name);
      }
      return;
    }

    const destination = path.join(machineRoot, safeDirectoryName(job.name));
    if (!dryRun) await mkdir(destination, { recursive: true });
    if (isSensitiveBackupSource(sourcePath)) {
      await addLog('warning', 'Источник резервной копии содержит системные каталоги и может включать секреты приложения (пароли, токены, htpasswd). Каталоги Backup Manager исключены автоматически.', job.name);
    }
    const baseArgs = [
      '-a',
      '--no-links',
      '--no-devices',
      '--no-specials',
      '--one-file-system',
      '--stats',
    ];
    baseArgs.push(...secretBackupExcludeArgs());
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
      const totalFileBytes = getRsyncStatBytes(result, 'Total file size');
      const transferredBytes = getRsyncStatBytes(result, 'Total transferred file size');
      const versionBytes = job.mode === 'history' ? totalFileBytes : 0;
      const additionalBytes = transferredBytes === null || versionBytes === null
        ? null
        : transferredBytes + versionBytes;
      job.storageEstimate = await buildStorageEstimate(transferredBytes, versionBytes, additionalBytes);
      job.lastStatus = previousStatus;
      await saveState();
      const estimateInsufficient = job.storageEstimate.remainingBytes !== null && job.storageEstimate.remainingBytes < 0;
      await addLog(
        deletionSummary.deletionCount || estimateInsufficient ? 'warning' : 'success',
        `${report}\n${storageEstimateMessage(job.storageEstimate)}`,
        job.name,
      );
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
      progressOutput = '';
      job.progress = 0;
      job.progressMessage = settings.retries > 1
        ? `Передача данных (попытка ${attempt}/${settings.retries})`
        : 'Передача данных';
      await saveState();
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
    job.progress = null;
    job.progressMessage = 'Проверка целостности копии…';
    job.verificationStatus = 'running';
    await saveState();
    await verifyRsyncCopy(buildRsyncArgs(false), {
      jobId,
      source: sourcePath,
      destination,
    });
    job.verificationStatus = 'success';
    await saveState();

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
          job.historyRetentionDays ?? 0,
          jobId,
          job.name,
          async () => {
            job.verificationStatus = 'running';
            job.progressMessage = 'Проверка целостности снимка истории…';
            await saveState();
          },
        );
        historySnapshotSkipped = snapshotResult.skipped;
        historyChangedFiles = snapshotResult.changedFiles || [];
        job.verificationStatus = historySnapshotSkipped ? 'error' : 'success';
        job.historyStatus = historySnapshotSkipped ? 'skipped' : 'success';
      } catch (error) {
        if (cancelledJobs.has(jobId)) throw error;
        if (job.verificationStatus === 'running') job.verificationStatus = 'error';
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
      await addLog(
        'success',
        `Синхронизация завершена. Проверка целостности пройдена.${job.mode === 'history' ? ' Снимок истории создан и проверен.' : ''}${stats ? ` ${stats}` : ''}`,
        job.name,
      );
    }
  } catch (error) {
    cancelled = cancelledJobs.has(jobId);
    if (cancelled) {
      job.lastStatus = 'cancelled';
      if (job.verificationStatus === 'running') job.verificationStatus = 'not-run';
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
      if (!dryRun && job.verificationStatus === 'running') job.verificationStatus = 'error';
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

async function resolveRecoveryPath(relativePath, allowRoot = true) {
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
  if (!allowRoot && !relative) {
    const error = new Error('Нельзя удалить корневой каталог хранилища этой машины.');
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

async function assertArchiveTreeSafe(root) {
  const resolvedRoot = await realpath(root);
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      const entryStats = await lstat(entryPath);
      if (entryStats.isSymbolicLink()) {
        throw new Error(`Архив содержит символическую ссылку: ${path.relative(resolvedRoot, entryPath)}`);
      }
      const resolvedEntry = await realpath(entryPath);
      const relative = path.relative(resolvedRoot, resolvedEntry);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`Архив содержит объект за пределами временного каталога: ${entry.name}`);
      }
      if (entryStats.isDirectory()) await walk(entryPath);
      else if (!entryStats.isFile()) {
        throw new Error(`Архив содержит неподдерживаемый тип объекта: ${entry.name}`);
      }
    }
  }
  await walk(resolvedRoot);
}

async function restoreRecoveryEntry(source, target, sourceStats) {
  if (sourceStats.isFile() && source.endsWith('.tar.gz')) {
    const listedNames = await runCommand('tar', ['-tzf', source]);
    for (const entry of listedNames.split(/\r?\n/).filter(Boolean)) {
      const normalized = entry.replaceAll('\\', '/');
      if (normalized.startsWith('/') || normalized.split('/').includes('..')) {
        throw new Error(`Архив содержит небезопасный путь: ${entry}`);
      }
    }

    const verboseListing = await runCommand('tar', ['-tvzf', source]);
    for (const line of verboseListing.split(/\r?\n/).filter(Boolean)) {
      const type = line.trimStart()[0];
      if (type && ['l', 'h', 'b', 'c', 'p'].includes(type)) {
        throw new Error(`Архив содержит неподдерживаемый тип объекта (${type}).`);
      }
    }

    const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-safe-restore-'));
    try {
      await runCommand('tar', [
        '--no-same-owner',
        '--no-same-permissions',
        '--no-overwrite-dir',
        '-xzf',
        source,
        '-C',
        temporaryDirectory,
      ]);
      await assertArchiveTreeSafe(temporaryDirectory);
      await runRsync(
        ['-rt', '--no-links', '--no-devices', '--no-specials', `${temporaryDirectory}${path.sep}`, `${target}${path.sep}`],
        { source: temporaryDirectory, destination: target },
      );
    } finally {
      await rm(temporaryDirectory, { recursive: true, force: true });
    }
    return;
  }
  const args = ['-a', '--no-links', '--no-devices', '--no-specials', '--one-file-system'];
  args.push(sourceStats.isDirectory() ? `${source}${path.sep}` : source, `${target}${path.sep}`);
  await runRsync(args, { source, destination: target });
}

async function verifyRecoveryRestore(source, sourceStats) {
  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-restore-test-'));
  const target = path.join(temporaryDirectory, 'restored');
  let restoreError;
  try {
    assertSeparatePaths(await realpath(temporaryDirectory), path.resolve(state.smbConfig.mountPoint));
    await mkdir(target);
    await restoreRecoveryEntry(source, target, sourceStats);
  } catch (error) {
    restoreError = error;
    throw error;
  } finally {
    try {
      await rm(temporaryDirectory, { recursive: true, force: true });
    } catch (cleanupError) {
      const message = `Не удалось удалить временные данные тестового восстановления ${temporaryDirectory}: ${cleanupError.message}`;
      if (restoreError) throw new Error(`${restoreError.message}\n${message}`, { cause: restoreError });
      throw new Error(message, { cause: cleanupError });
    }
  }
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

async function createLocalDirectory(requestedPath) {
  if (typeof requestedPath !== 'string' || !path.isAbsolute(requestedPath) ||
      requestedPath.length > 4096 || requestedPath.includes('\0')) {
    const error = new Error('Путь должен быть допустимым абсолютным путём.');
    error.status = 400;
    throw error;
  }
  const directoryPath = path.resolve(requestedPath);
  if (directoryPath === path.parse(directoryPath).root) {
    const error = new Error('Нельзя создать каталог в корне файловой системы.');
    error.status = 400;
    throw error;
  }
  const parentPath = path.dirname(directoryPath);
  const resolvedParent = await realpath(parentPath);
  if (!(await stat(resolvedParent)).isDirectory()) {
    const error = new Error('Родительский каталог не существует или недоступен.');
    error.status = 400;
    throw error;
  }
  assertSeparatePaths(directoryPath, path.resolve(state.smbConfig.mountPoint));
  try {
    await mkdir(directoryPath);
  } catch (error) {
    if (error.code === 'EEXIST') {
      const existingError = new Error('Каталог с таким именем уже существует.');
      existingError.status = 409;
      throw existingError;
    }
    throw error;
  }
  const resolvedPath = await realpath(directoryPath);
  if (resolvedPath !== directoryPath) {
    await rm(directoryPath, { recursive: true, force: true });
    const error = new Error('Каталог не должен проходить через символическую ссылку.');
    error.status = 400;
    throw error;
  }
  return { path: directoryPath };
}

const directCopyStatuses = new BoundedStatusMap();

function requireAbsoluteSource(sourcePath) {
  if (typeof sourcePath !== 'string' || sourcePath.length > 4096 ||
      sourcePath.includes('\0') || !path.isAbsolute(sourcePath)) {
    const error = new Error('Путь источника должен быть допустимым абсолютным путём.');
    error.status = 400;
    throw error;
  }
  return path.resolve(sourcePath);
}

function globPatternToRegex(pattern) {
  let regex = '^';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*') {
      let end = index + 1;
      while (pattern[end] === '*') end += 1;
      if (end - index > 1 && pattern[end] === '/') {
        regex += '(?:.*/)?';
        index = end;
      } else {
        regex += end - index > 1 ? '.*' : '[^/]*';
        index = end - 1;
      }
    } else if (character === '?') {
      regex += '[^/]';
    } else if (character === '[') {
      let end = index + 1;
      if (pattern[end] === '!' || pattern[end] === '^') end += 1;
      if (pattern[end] === ']') end += 1;
      const closingBracket = pattern.indexOf(']', end);
      if (closingBracket === -1) {
        regex += '\\[';
      } else {
        const characterClass = pattern.slice(index + 1, closingBracket).replace(/^!/, '^');
        regex += `[${characterClass}]`;
        index = closingBracket;
      }
    } else {
      regex += /[\\^$.*+?()[\]{}|]/.test(character) ? `\\${character}` : character;
    }
  }
  return new RegExp(`${regex}$`);
}

function compileRsyncExcludePattern(rawPattern) {
  let pattern = rawPattern.trim();
  if (!pattern) return null;
  const directoryOnly = pattern.endsWith('/');
  if (directoryOnly) pattern = pattern.slice(0, -1);
  const anchored = pattern.startsWith('/');
  if (anchored) pattern = pattern.slice(1);

  const recursiveDirectoryPrefix = pattern.endsWith('/***') ? pattern.slice(0, -4) : null;
  const patternRegex = globPatternToRegex(pattern);
  const directoryPrefixRegex = recursiveDirectoryPrefix === null
    ? null
    : globPatternToRegex(recursiveDirectoryPrefix);
  const pathPattern = pattern.includes('/') || pattern.includes('**');

  return (relativePath, isDirectory) => {
    if (directoryOnly && !isDirectory) return false;
    const components = relativePath.split('/');
    const candidates = anchored
      ? [relativePath]
      : pathPattern
        ? components.map((_, index) => components.slice(index).join('/'))
        : components;
    return candidates.some(candidate =>
      patternRegex.test(candidate) || (isDirectory && directoryPrefixRegex?.test(candidate)),
    );
  };
}

async function calculateSourceSize(sourcePaths) {
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0 || sourcePaths.length > 100) {
    const error = new Error('Выберите от одного до 100 исходных каталогов.');
    error.status = 400;
    throw error;
  }
  let bytes = 0;
  let files = 0;
  let visitedDirectories = 0;
  const directories = [];
  const excludeMatchers = (state.settings.excludePatterns || [])
    .filter(pattern => typeof pattern === 'string')
    .map(compileRsyncExcludePattern)
    .filter(Boolean);

  async function walk(directory, relativeDirectory = '', selectedSource = false) {
    visitedDirectories += 1;
    if (visitedDirectories > 100000) {
      const error = new Error('Обход исходных каталогов остановлен: дерево содержит более 100000 каталогов.');
      error.status = 413;
      throw error;
    }
    const resolved = await realpath(directory);
    const stats = await stat(resolved);
    if (!stats.isDirectory()) {
      const error = new Error(`Источник «${directory}» не является каталогом.`);
      error.status = 400;
      throw error;
    }
    if (selectedSource) directories.push(resolved);
    for (const entry of await readdir(resolved, { withFileTypes: true })) {
      const entryPath = path.join(resolved, entry.name);
      const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!directCopyExcludedDirectories.has(entry.name) &&
            !excludeMatchers.some(matches => matches(relativePath, true))) {
          await walk(entryPath, relativePath);
        }
      } else if (entry.isFile() &&
          !directCopyExcludedSuffixes.some(suffix => entry.name.endsWith(suffix)) &&
          !excludeMatchers.some(matches => matches(relativePath, false))) {
        const entryStats = await lstat(entryPath);
        bytes += entryStats.size;
        files += 1;
        if (files > 1000000) {
          const error = new Error('Обход исходных каталогов остановлен: найдено более 1000000 файлов.');
          error.status = 413;
          throw error;
        }
      }
    }
  }

  for (const source of sourcePaths) {
    await walk(requireAbsoluteSource(source), '', true);
  }
  return { bytes, files, directories };
}

function getHostname() {
  return os.hostname().trim().replace(/[^\w.-]/g, '-').replace(/^[.-]+|[.-]+$/g, '') || 'backup-host';
}

async function withTemporarySshPassword(password, operation) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 4096) {
    const error = new Error('Укажите пароль SSH.');
    error.status = 400;
    throw error;
  }
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-ssh-'));
  const passwordFile = path.join(tempDirectory, 'password');
  try {
    await writeFile(passwordFile, `${password}\n`, { mode: 0o600 });
    await chmod(passwordFile, 0o600);
    return await operation(passwordFile);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\"'\"'`)}'`;
}

function validateSshRequest(body) {
  const host = typeof body.host === 'string' ? body.host.trim() : '';
  const username = typeof body.username === 'string' ? body.username.trim() : '';
  const port = Number(body.port ?? 22);
  if (!host || host.length > 253 || /[\r\n\s]/.test(host)) {
    const error = new Error('Укажите корректный IP-адрес или имя целевого ПК.');
    error.status = 400;
    throw error;
  }
  if (!username || username.length > 128 || !/^[A-Za-z_][A-Za-z0-9_.-]*\$?$/.test(username)) {
    const error = new Error('Укажите корректное имя пользователя SSH.');
    error.status = 400;
    throw error;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    const error = new Error('Порт SSH должен быть числом от 1 до 65535.');
    error.status = 400;
    throw error;
  }
  return { host, username, port, password: body.password, destination: body.destination };
}

function listUsbDevices() {
  const result = spawnSync('lsblk', ['-J', '-b', '-o', 'NAME,KNAME,PATH,TYPE,SIZE,FSTYPE,MOUNTPOINTS,RM,RO,MODEL,SERIAL,TRAN'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.status !== 0) {
    const error = new Error('Не удалось получить список USB-накопителей.');
    error.status = 500;
    throw error;
  }
  const parsed = JSON.parse(result.stdout || '{"blockdevices":[]}');
  const devices = [];
  const visit = (items) => {
    for (const item of items || []) {
      if (item.type === 'disk' && (item.rm === true || item.tran === 'usb')) {
        const mountPoints = [];
        let filesystem = item.fstype || null;
        const collectMountPoints = (partition) => {
          if (Array.isArray(partition.mountpoints)) {
            mountPoints.push(...partition.mountpoints.filter(Boolean));
          }
          if (!filesystem && partition.fstype) filesystem = partition.fstype;
          for (const child of partition.children || []) collectMountPoints(child);
        };
        collectMountPoints(item);
        devices.push({
          name: item.name,
          path: item.path || `/dev/${item.name}`,
          model: (item.model || 'USB накопитель').trim(),
          serial: (item.serial || '').trim(),
          sizeBytes: Number(item.size || 0),
          filesystem,
          mountPoints: [...new Set(mountPoints)],
          readonly: item.ro === true,
          removable: true,
        });
      }
      visit(item.children);
    }
  };
  visit(parsed.blockdevices);
  return devices;
}

function requireUsbDevice(devicePath) {
  const devices = listUsbDevices();
  const device = devices.find(item => item.path === devicePath);
  if (!device) {
    const error = new Error('Выберите примонтированный съёмный USB-накопитель.');
    error.status = 400;
    throw error;
  }
  if (device.mountPoints.length === 0) {
    const error = new Error('USB-накопитель должен быть примонтирован перед копированием.');
    error.status = 409;
    throw error;
  }
  return device;
}

setInterval(() => {
  const now = new Date();
  const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
  for (const job of state.jobs) {
    if (scheduleIsDue(job, now) &&
        !job.pendingDeletionApproval &&
        job.lastScheduledRun !== minuteKey &&
        scheduledRuns.get(job.id) !== minuteKey) {
      scheduledRuns.set(job.id, minuteKey);
      job.lastScheduledRun = minuteKey;
      void saveState();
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
    if (request.method === 'DELETE' && url.pathname === '/api/logs') {
      const body = await readJson(request);
      if (body.all === true && body.from === undefined && body.to === undefined) {
        const deletedCount = state.logs.length;
        state.logs = [];
        await saveState();
        return sendJson(response, 200, { ok: true, deletedCount });
      }

      const parseCanonicalTimestamp = value => {
        if (typeof value !== 'string') return null;
        const timestamp = Date.parse(value);
        return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
          ? timestamp
          : null;
      };
      const from = parseCanonicalTimestamp(body.from);
      const to = parseCanonicalTimestamp(body.to);
      if (from === null || to === null || from >= to || body.all !== undefined) {
        const error = new Error('Укажите корректный период очистки журнала.');
        error.status = 400;
        throw error;
      }

      const previousCount = state.logs.length;
      state.logs = state.logs.filter(log => {
        const timestamp = Date.parse(log.timestamp);
        return Number.isNaN(timestamp) || timestamp < from || timestamp >= to;
      });
      const deletedCount = previousCount - state.logs.length;
      await saveState();
      return sendJson(response, 200, { ok: true, deletedCount });
    }
    if (request.method === 'GET' && url.pathname === '/api/settings/export') {
      const { smtpPassword, webhookSecret, ...settings } = state.settings;
      return sendJson(response, 200, {
        format: 'backup-manager-settings',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings,
        smbConfig: {
          ...state.smbConfig,
          password: '',
          connected: false,
        },
        jobs: state.jobs.map(job => ({
          name: job.name,
          sourcePath: job.sourcePath,
          enabled: job.enabled,
          schedule: job.schedule,
          mode: job.mode || 'sync',
          ...(job.mode === 'history' ? {
            historyRetention: job.historyRetention ?? 10,
            historyRetentionDays: job.historyRetentionDays ?? 0,
          } : {}),
          ...(job.mode === 'archive' ? {
            archiveRetention: job.archiveRetention ?? 1,
            archiveRetentionDays: job.archiveRetentionDays ?? 0,
          } : {}),
        })),
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/settings/import') {
      if (runningJobs.size > 0) {
        const error = new Error('Нельзя импортировать настройки, пока выполняются задания.');
        error.status = 409;
        throw error;
      }
      const body = await readJson(request);
      if (body.format !== 'backup-manager-settings' || body.version !== 1 ||
          !body.settings || typeof body.settings !== 'object' || Array.isArray(body.settings) ||
          !body.smbConfig || typeof body.smbConfig !== 'object' || Array.isArray(body.smbConfig) ||
          !Array.isArray(body.jobs) || body.jobs.length > 100) {
        const error = new Error('Файл настроек имеет неподдерживаемый формат или содержит неверные данные.');
        error.status = 400;
        throw error;
      }
      const importedSettings = normalizeSettings({ ...body.settings, smtpPassword: '' }, { preserveSmtpPassword: false });
      const importedSmbConfig = ['server', 'share', 'username'].some(key => body.smbConfig[key])
        ? validateSmbConfig({ ...body.smbConfig, password: '' })
        : defaultState().smbConfig;
      const importedJobs = body.jobs.map(job => {
        if (!job || typeof job !== 'object' || Array.isArray(job)) {
          const error = new Error('Каждое задание в файле импорта должно быть объектом.');
          error.status = 400;
          throw error;
        }
        const mode = validateJobMode(job.mode ?? 'sync');
        const sourcePath = requireString(job.sourcePath, 'путь к каталогу', 1024);
        if (!path.isAbsolute(sourcePath)) {
          const error = new Error('Путь к исходному каталогу в файле импорта должен быть абсолютным.');
          error.status = 400;
          throw error;
        }
        return {
          id: randomUUID(),
          name: requireString(job.name, 'название', 100),
          sourcePath,
          enabled: Boolean(job.enabled),
          schedule: validateSchedule(job.schedule),
          mode,
          ...(mode === 'history' ? {
            historyRetention: validateRetention(job.historyRetention, 'снимков истории'),
            historyRetentionDays: validateRetentionDays(job.historyRetentionDays, 'снимков истории'),
          } : {}),
          ...(mode === 'archive' ? {
            archiveRetention: validateRetention(job.archiveRetention, 'архивов', 1),
            archiveRetentionDays: validateRetentionDays(job.archiveRetentionDays, 'архивов'),
          } : {}),
          size: '—',
          filesCount: 0,
          lastRun: null,
          lastStatus: 'never',
          verificationStatus: 'not-run',
        };
      });
      const importedNames = new Set();
      for (const importedJob of importedJobs) {
        const normalizedName = safeDirectoryName(importedJob.name).toLocaleLowerCase();
        if (importedNames.has(normalizedName)) {
          const error = new Error(`Импорт содержит конфликтующие названия задания: «${importedJob.name}».`);
          error.status = 400;
          throw error;
        }
        importedNames.add(normalizedName);
      }
      const previousState = { settings: state.settings, smbConfig: state.smbConfig, jobs: state.jobs };
      state.settings = importedSettings;
      state.smbConfig = { ...importedSmbConfig, password: '', connected: false };
      state.jobs = importedJobs;
      try {
        await saveState();
      } catch (error) {
        state.settings = previousState.settings;
        state.smbConfig = previousState.smbConfig;
        state.jobs = previousState.jobs;
        throw error;
      }
      await addLog('info', 'Импортированы общие настройки и задания. Пароли SMB и SMTP необходимо настроить повторно.');
      return sendJson(response, 200, { ok: true, jobsImported: importedJobs.length });
    }
    if (request.method === 'POST' && url.pathname === '/api/settings/test-email') {
      await sendEmailNotification(
        'Проверка настроек SMTP',
        'Тестовое сообщение Backup Manager. Если вы его получили, настройки SMTP работают.',
      );
      return sendJson(response, 200, { ok: true });
    }
    if (request.method === 'POST' && url.pathname === '/api/settings/test-webhook') {
      await sendWebhookNotification(
        'success',
        'Тестовое уведомление Backup Manager.',
        null,
        'Проверка настроек Webhook',
        'Тестовое сообщение Backup Manager. Если endpoint получил запрос, настройки Webhook работают.',
      );
      return sendJson(response, 200, { ok: true });
    }
    if (request.method === 'POST' && url.pathname === '/api/settings/test-hook') {
      await sendHookNotification(
        'success',
        'Тестовое уведомление Backup Manager.',
        null,
        'Проверка локального hook-скрипта',
        'Тестовое сообщение Backup Manager. Если скрипт завершился успешно, настройки hook работают.',
      );
      return sendJson(response, 200, { ok: true });
    }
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
        const preparedUpdate = await preparePackageUpdate(
          update,
          dataDir,
          path.join(serverDirectory, 'install-package-update.sh'),
        );
        let updateStarted = false;
        const startUpdate = () => {
          if (updateStarted) return;
          updateStarted = true;
          setImmediate(() => {
            void preparedUpdate.start().catch(error => {
              console.error('Failed to start package update:', error);
            });
          });
        };
        response.once('finish', startUpdate);
        response.once('close', startUpdate);
        return sendJson(response, 202, preparedUpdate.status);
      } finally {
        updateInstallStarting = false;
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/directories') {
      return sendJson(response, 200, await listLocalDirectories(url.searchParams.get('path')));
    }
    if (request.method === 'POST' && url.pathname === '/api/directories') {
      const body = await readJson(request);
      const directoryPath = requireString(body.path, 'путь к каталогу', 4096);
      return sendJson(response, 200, await createLocalDirectory(directoryPath));
    }

    if (request.method === 'POST' && url.pathname === '/api/jobs') {
      const body = await readJson(request);
      const mode = validateJobMode(body.mode ?? 'sync');
      assertUniqueJobName(requireString(body.name, 'название', 100));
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
        verificationStatus: 'not-run',
      };
      if (mode === 'history') {
        job.historyRetention = validateRetention(body.historyRetention, 'снимков истории');
        job.historyRetentionDays = validateRetentionDays(body.historyRetentionDays, 'снимков истории', 365);
      }
      if (mode === 'archive') {
        job.archiveRetention = validateRetention(body.archiveRetention, 'архивов', 1);
        job.archiveRetentionDays = validateRetentionDays(body.archiveRetentionDays, 'архивов', 365);
      }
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
        const previousMode = job.mode || 'sync';
        const mode = 'mode' in body ? validateJobMode(body.mode) : previousMode;
        if ('enabled' in body) job.enabled = Boolean(body.enabled);
        if ('schedule' in body) job.schedule = validateSchedule(body.schedule);
        if ('name' in body) {
          const nextName = requireString(body.name, 'название', 100);
          assertUniqueJobName(nextName, job.id);
          job.name = nextName;
        }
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
        }
        if (mode === 'history') {
          job.historyRetentionDays = validateRetentionDays(
            body.historyRetentionDays ?? job.historyRetentionDays,
            'снимков истории',
            previousMode === 'history' ? 0 : 365,
          );
        } else {
          delete job.historyRetention;
          delete job.historyRetentionDays;
        }
        if (mode === 'archive' && ('archiveRetention' in body || !job.archiveRetention)) {
          job.archiveRetention = validateRetention(body.archiveRetention ?? job.archiveRetention, 'архивов', 1);
        }
        if (mode === 'archive') {
          job.archiveRetentionDays = validateRetentionDays(
            body.archiveRetentionDays ?? job.archiveRetentionDays,
            'архивов',
            previousMode === 'archive' ? 0 : 365,
          );
        } else {
          delete job.archiveRetention;
          delete job.archiveRetentionDays;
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

    if (request.method === 'DELETE' && url.pathname === '/api/recovery') {
      const relativePath = url.searchParams.get('path') || '';
      const target = await resolveRecoveryPath(relativePath, false);
      const targetStats = await lstat(target);
      if (!targetStats.isFile() && !targetStats.isDirectory()) {
        const error = new Error('Удалять можно только файлы и каталоги.');
        error.status = 400;
        throw error;
      }
      const operationId = randomUUID();
      recoveryDeletionStatuses.set(operationId, {
        id: operationId,
        status: 'running',
        message: 'Удаление выполняется на SMB-сервере.',
      });
      void (async () => {
        try {
          await rm(target, { recursive: targetStats.isDirectory() });
        } catch (error) {
          const message = error.message || 'Не удалось удалить объект из хранилища.';
          recoveryDeletionStatuses.set(operationId, { id: operationId, status: 'error', message });
          try {
            await addLog('error', `Не удалось удалить объект из хранилища восстановления ${relativePath}: ${message}`);
          } catch (loggingError) {
            console.error('Recovery deletion logging error:', loggingError);
          }
          return;
        }
        recoveryDeletionStatuses.set(operationId, {
          id: operationId,
          status: 'success',
          message: 'Объект удалён из хранилища.',
        });
        try {
          await addLog('info', `Удалён объект из хранилища восстановления: ${relativePath}.`);
        } catch (loggingError) {
          console.error('Recovery deletion logging error:', loggingError);
        }
      })();
      return sendJson(response, 202, recoveryDeletionStatuses.get(operationId));
    }

    if (request.method === 'GET' && url.pathname === '/api/recovery/delete-status') {
      const status = recoveryDeletionStatuses.get(url.searchParams.get('id') || '');
      if (!status) return sendJson(response, 404, { error: 'Операция удаления не найдена.' });
      return sendJson(response, 200, status);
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
      try {
        await restoreRecoveryEntry(source, target, sourceStats);
        if (process.getuid?.() === 0) {
          await setRecoveryOwner(target, targetParentStats.uid, targetParentStats.gid);
        }
        await addLog('success', `Данные восстановлены в ${target}.`);
      } catch (error) {
        await addLog('error', `Ошибка восстановления: ${error.message}`);
        throw error;
      }
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/api/recovery/verify') {
      const body = await readJson(request);
      const source = await resolveRecoveryPath(body.path);
      const sourceStats = await stat(source);
      if (!sourceStats.isFile() && !sourceStats.isDirectory()) {
        const error = new Error('Выбранный объект нельзя восстановить.');
        error.status = 400;
        throw error;
      }
      try {
        await verifyRecoveryRestore(source, sourceStats);
        await addLog('success', `Тестовое восстановление прошло успешно: ${body.path}.`);
      } catch (error) {
        await addLog('error', `Ошибка тестового восстановления: ${error.message}`);
        throw error;
      }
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

    if (request.method === 'POST' && url.pathname === '/api/direct-copy/source-size') {
      const body = await readJson(request);
      const result = await calculateSourceSize(body.sources);
      return sendJson(response, 200, { bytes: result.bytes, files: result.files });
    }

    if (request.method === 'GET' && url.pathname === '/api/direct-copy/usb/devices') {
      const devices = listUsbDevices();
      const enriched = await Promise.all(devices.map(async device => {
        if (device.mountPoints.length === 0) return { ...device, freeBytes: 0, totalBytes: device.sizeBytes };
        try {
          const space = await statfs(device.mountPoints[0]);
          const blockSize = Number(space.bsize || 0);
          return {
            ...device,
            freeBytes: Number(space.bfree || 0) * blockSize,
            totalBytes: Number(space.blocks || 0) * blockSize,
          };
        } catch {
          return { ...device, freeBytes: 0, totalBytes: device.sizeBytes };
        }
      }));
      return sendJson(response, 200, { devices: enriched });
    }

    if (request.method === 'POST' && url.pathname === '/api/direct-copy/ssh/test') {
      const body = await readJson(request);
      const ssh = validateSshRequest(body);
      await withTemporarySshPassword(ssh.password, async passwordFile => {
        await runCommand('sshpass', [
          '-f', passwordFile,
          'ssh', '-p', String(ssh.port),
          '-o', 'BatchMode=no',
          '-o', 'ConnectTimeout=10',
          '-o', 'StrictHostKeyChecking=accept-new',
          `${ssh.username}@${ssh.host}`, 'true',
        ]);
      });
      return sendJson(response, 200, { available: true });
    }

    if (request.method === 'POST' && url.pathname === '/api/direct-copy/ssh/check-destination') {
      const body = await readJson(request);
      const ssh = validateSshRequest(body);
      const destination = typeof ssh.destination === 'string' ? ssh.destination.trim() : '';
      if (!destination || destination.length > 4096 || !path.posix.isAbsolute(destination)) {
        const error = new Error('Назначение должно быть абсолютным каталогом на целевом ПК.');
        error.status = 400;
        throw error;
      }
      const destinationRoot = path.posix.join(destination, getHostname());
      await withTemporarySshPassword(ssh.password, async passwordFile => {
        const remoteCommand = `mkdir -p -- ${shellEscape(destinationRoot)} && test -w ${shellEscape(destinationRoot)}`;
        await runCommand('sshpass', [
          '-f', passwordFile,
          'ssh', '-p', String(ssh.port),
          '-o', 'BatchMode=no',
          '-o', 'ConnectTimeout=10',
          '-o', 'StrictHostKeyChecking=accept-new',
          `${ssh.username}@${ssh.host}`, remoteCommand,
        ]);
      });
      return sendJson(response, 200, { available: true, destination: destinationRoot });
    }

    if (request.method === 'POST' && url.pathname === '/api/direct-copy/ssh') {
      const body = await readJson(request);
      const ssh = validateSshRequest(body);
      const destination = typeof ssh.destination === 'string' ? ssh.destination.trim() : '';
      if (!destination || !path.posix.isAbsolute(destination)) {
        const error = new Error('Назначение должно быть абсолютным каталогом на целевом ПК.');
        error.status = 400;
        throw error;
      }
      const sourceResult = await calculateSourceSize(body.sources);
      const operationId = randomUUID();
      const destinationRoot = path.posix.join(destination, getHostname());
      let destinationLockKey;
      try {
        destinationLockKey = acquireDestinationLock(`ssh://${ssh.host}:${ssh.port}${destinationRoot}`);
      } catch (error) {
        error.status = 409;
        throw error;
      }
      directCopyStatuses.set(operationId, {
        id: operationId,
        type: 'ssh',
        status: 'running',
        progress: 0,
        message: 'Подключение по SSH…',
        bytes: sourceResult.bytes,
      });

      void (async () => {
        try {
          await withTemporarySshPassword(ssh.password, async passwordFile => {
            const remoteCommand = `mkdir -p -- ${shellEscape(destinationRoot)} && test -w ${shellEscape(destinationRoot)}`;
            await runCommand('sshpass', [
              '-f', passwordFile, 'ssh', '-p', String(ssh.port),
              '-o', 'BatchMode=no', '-o', 'ConnectTimeout=15',
              '-o', 'StrictHostKeyChecking=accept-new',
              `${ssh.username}@${ssh.host}`, remoteCommand,
            ]);
            const sshTransport = `sshpass -f ${shellEscape(passwordFile)} ssh -p ${ssh.port} -o BatchMode=no -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15`;
            const copies = [];
            for (const source of sourceResult.directories) {
              const target = path.posix.join(destinationRoot, path.basename(source));
              const args = [
                '-aHAX', '--numeric-ids', '--info=progress2',
                ...directCopyExcludeArgs,
                ...secretBackupExcludeArgs(),
                ...state.settings.excludePatterns.map(pattern => `--exclude=${pattern}`),
                '--no-specials', '--no-devices',
                '-e', sshTransport,
                `${source}${path.sep}`, `${ssh.username}@${ssh.host}:${target}/`,
              ];
              await runCommand('rsync', args, {
                onStderr(chunk) {
                  const matches = [...String(chunk).matchAll(/(\d{1,3})%/g)];
                  if (matches.length) {
                    const progress = Math.min(100, Number(matches[matches.length - 1][1]));
                    directCopyStatuses.set(operationId, {
                      ...directCopyStatuses.get(operationId),
                      progress,
                      message: 'Копирование по SSH…',
                    });
                  }
                },
              });
              copies.push({
                args,
                source,
                destination: `${ssh.username}@${ssh.host}:${target}/`,
              });
            }
            directCopyStatuses.set(operationId, {
              ...directCopyStatuses.get(operationId),
              progress: 0,
              message: 'Проверка целостности по SSH…',
            });
            for (const copy of copies) {
              await verifyRsyncCopy(copy.args, copy);
            }
          });
          directCopyStatuses.set(operationId, {
            ...directCopyStatuses.get(operationId),
            status: 'success',
            progress: 100,
            message: 'Копирование завершено. Целостность проверена.',
          });
          await addLog('success', `Резервная копия по SSH завершена: ${destinationRoot}`);
        } catch (error) {
          directCopyStatuses.set(operationId, {
            ...directCopyStatuses.get(operationId),
            status: 'error',
            message: error.message || 'Ошибка копирования по SSH.',
          });
          await addLog('error', `Ошибка резервной копии по SSH: ${error.message}`);
        } finally {
          destinationLocks.delete(destinationLockKey);
        }
      })();
      return sendJson(response, 202, directCopyStatuses.get(operationId));
    }

    if (request.method === 'POST' && url.pathname === '/api/direct-copy/usb/copy') {
      const body = await readJson(request);
      const device = requireUsbDevice(typeof body.device === 'string' ? body.device : '');
      if (device.readonly) {
        const error = new Error('USB-накопитель защищён от записи.');
        error.status = 409;
        throw error;
      }
      const sourceResult = await calculateSourceSize(body.sources);
      const mountPoint = device.mountPoints[0];
      const space = await statfs(mountPoint);
      const freeBytes = Number(space.bfree || 0) * Number(space.bsize || 0);
      if (freeBytes < sourceResult.bytes) {
        const error = new Error(`Недостаточно места: нужно ${sourceResult.bytes} Б, свободно ${freeBytes} Б.`);
        error.status = 409;
        throw error;
      }
      const destinationRoot = path.join(mountPoint, getHostname());
      await mkdir(destinationRoot, { recursive: true });
      let destinationLockKey;
      try {
        destinationLockKey = acquireDestinationLock(path.resolve(destinationRoot));
      } catch (error) {
        error.status = 409;
        throw error;
      }
      const operationId = randomUUID();
      directCopyStatuses.set(operationId, {
        id: operationId,
        type: 'usb',
        status: 'running',
        progress: 0,
        message: 'Подготовка копирования на USB…',
        bytes: sourceResult.bytes,
      });
      void (async () => {
        try {
          let completedSources = 0;
          const copies = [];
          const filesystem = (device.filesystem || '').toLowerCase();
          const metadataArgs = usbFilesystemsWithPosixMetadata.has(filesystem)
            ? ['-aHAX', '--no-owner', '--no-group']
            : ['-rt'];
          for (const source of sourceResult.directories) {
            const target = path.join(destinationRoot, path.basename(source));
            const args = [
              ...metadataArgs, '--no-links', '--info=progress2',
              ...directCopyExcludeArgs,
              ...secretBackupExcludeArgs(),
              ...state.settings.excludePatterns.map(pattern => `--exclude=${pattern}`),
              '--no-specials', '--no-devices',
              `${source}${path.sep}`, `${target}${path.sep}`,
            ];
            await runCommand('rsync', args, {
              onStderr(chunk) {
                const matches = [...String(chunk).matchAll(/(\d{1,3})%/g)];
                if (matches.length) {
                  const sourceProgress = Math.min(100, Number(matches[matches.length - 1][1]));
                  const progress = Math.round(((completedSources * 100) + sourceProgress) / sourceResult.directories.length);
                  directCopyStatuses.set(operationId, {
                    ...directCopyStatuses.get(operationId),
                    progress,
                    message: 'Копирование на USB…',
                  });
                }
              },
            });
            copies.push({ args, source, destination: target });
            completedSources += 1;
          }
          directCopyStatuses.set(operationId, {
            ...directCopyStatuses.get(operationId),
            progress: 0,
            message: 'Проверка целостности на USB…',
          });
          for (const copy of copies) {
            await verifyRsyncCopy(copy.args, copy);
          }
          directCopyStatuses.set(operationId, {
            ...directCopyStatuses.get(operationId),
            status: 'success',
            progress: 100,
            message: 'Копирование завершено. Целостность проверена.',
          });
          await addLog('success', `Резервная копия на USB завершена: ${destinationRoot}`);
        } catch (error) {
          directCopyStatuses.set(operationId, {
            ...directCopyStatuses.get(operationId),
            status: 'error',
            message: error.message || 'Ошибка копирования на USB.',
          });
          await addLog('error', `Ошибка резервной копии на USB: ${error.message}`);
        } finally {
          destinationLocks.delete(destinationLockKey);
        }
      })();
      return sendJson(response, 202, directCopyStatuses.get(operationId));
    }

    if (request.method === 'POST' && url.pathname === '/api/direct-copy/usb/format') {
      if (process.getuid?.() !== 0) {
        const error = new Error('Для форматирования накопителя backend должен работать с правами root.');
        error.status = 403;
        throw error;
      }
      const body = await readJson(request);
      const device = listUsbDevices().find(item => item.path === body.device);
      if (!device) {
        const error = new Error('Выберите съёмный USB-накопитель.');
        error.status = 400;
        throw error;
      }
      if (device.readonly) {
        const error = new Error('USB-накопитель защищён от записи.');
        error.status = 409;
        throw error;
      }
      if (body.confirmName !== device.name) {
        const error = new Error('Подтвердите форматирование именем накопителя.');
        error.status = 400;
        throw error;
      }
      const format = body.format;
      if (!['ntfs', 'ext4', 'exfat'].includes(format)) {
        const error = new Error('Выберите NTFS, ext4 или exFAT.');
        error.status = 400;
        throw error;
      }
      const volumeLabel = validateUsbVolumeLabel(format, body.volumeLabel);
      for (const mountPoint of device.mountPoints) await runCommand('umount', ['--', mountPoint]);
      if (format === 'ntfs') {
        await runCommand('sfdisk', ['--wipe', 'always', '--wipe-partitions', 'always', '--label', 'gpt', device.path], {
          input: ', , EBD0A0A2-B9E5-4433-87C0-68B6B72699C7\n',
        });
        await runCommand('udevadm', ['settle']);
        const partitionPath = `${device.path}${/\d$/.test(device.path) ? 'p1' : '1'}`;
        await runCommand('mkfs.ntfs', ['-f', '-L', volumeLabel, partitionPath]);
      }
      if (format === 'ext4') await runCommand('mkfs.ext4', ['-F', '-L', volumeLabel, device.path]);
      if (format === 'exfat') await runCommand('mkfs.exfat', ['-L', volumeLabel, device.path]);
      await addLog('warning', `USB-накопитель ${device.path} отформатирован в ${format.toUpperCase()} с меткой «${volumeLabel}».`);
      return sendJson(response, 200, { ok: true });
    }

    if (request.method === 'GET' && url.pathname === '/api/direct-copy/status') {
      const status = directCopyStatuses.get(url.searchParams.get('id') || '');
      if (!status) return sendJson(response, 404, { error: 'Операция копирования не найдена.' });
      return sendJson(response, 200, status);
    }

    if (request.method === 'PUT' && url.pathname === '/api/settings') {
      const body = await readJson(request);
      state.settings = normalizeSettings(body);
      for (const job of state.jobs) {
        if (!job.pendingDeletionApproval) continue;
        job.lastStatus = job.pendingDeletionApproval.previousStatus;
        delete job.pendingDeletionApproval;
      }
      await saveState();
      await addLog('info', 'Сохранены общие настройки.');
      return sendJson(response, 200, publicState().settings);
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
