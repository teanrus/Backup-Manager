import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { chmod, chown, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

let baseUrl;
let dataDir;
let backend;
let staleMountPoint;
let mockSmbMountPoint;
let mockUsbMountPoint;
let readonlyMountPoint;
const currentDir = dirname(fileURLToPath(import.meta.url));
const testToken = 'test-api-token';
const legacyExcludePatterns = [
  '.*',
  '/thinclient_drives/***',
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

function apiRequest(url, options = {}) {
  return fetch(url, {
    ...options,
    headers: {
      ...options.headers,
      Authorization: `Basic ${Buffer.from(`backup:${testToken}`).toString('base64')}`,
    },
  });
}

function decodeSmtpMessage(message) {
  const separator = message.indexOf('\n\n');
  if (separator === -1) return message;
  const headers = message.slice(0, separator);
  const body = message.slice(separator + 2);
  if (/content-transfer-encoding:\s*base64/i.test(headers)) {
    return Buffer.from(body.replace(/\s/g, ''), 'base64').toString('utf8');
  }
  if (/content-transfer-encoding:\s*quoted-printable/i.test(headers)) {
    const bytes = body.replace(/=\r?\n/g, '').replace(/=([a-f\d]{2})/gi, (_match, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
    return Buffer.from(bytes, 'binary').toString('utf8');
  }
  return body;
}

function startMockSmtp() {
  let messageCount = 0;
  const messages = [];
  const server = createServer(socket => {
    socket.setEncoding('utf8');
    socket.write('220 mock SMTP ready\r\n');
    let buffered = '';
    let receivingMessage = false;
    let currentMessage = '';
    socket.on('data', chunk => {
      buffered += chunk;
      let newline;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline).replace(/\r$/, '');
        buffered = buffered.slice(newline + 1);
        if (receivingMessage) {
          if (line === '.') {
            receivingMessage = false;
            messageCount += 1;
            messages.push(currentMessage);
            currentMessage = '';
            socket.write('250 message accepted\r\n');
          } else {
            currentMessage += `${line}\n`;
          }
          continue;
        }
        if (line.startsWith('EHLO') || line.startsWith('HELO')) {
          socket.write('250-mock SMTP\r\n250-AUTH PLAIN\r\n250 PIPELINING\r\n');
        } else if (line.startsWith('AUTH PLAIN')) {
          socket.write('235 authenticated\r\n');
        } else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) {
          socket.write('250 accepted\r\n');
        } else if (line === 'DATA') {
          receivingMessage = true;
          socket.write('354 send message\r\n');
        } else if (line === 'QUIT') {
          socket.write('221 closing\r\n');
        }
      }
    });
  });
  return {
    server,
    get messageCount() { return messageCount; },
    messages,
  };
}

before(async () => {
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'backup-manager-api-'));
  await writeFile(path.join(dataDir, 'state.json'), JSON.stringify({
    schemaVersion: 1,
    jobs: [{
      id: 'legacy-sync',
      name: 'Legacy documents',
      sourcePath: path.join(dataDir, 'legacy-documents'),
      enabled: false,
      schedule: { type: 'manual' },
      size: '—',
      filesCount: 0,
      lastRun: null,
      lastStatus: 'never',
    }],
    settings: { excludePatterns: legacyExcludePatterns, createArchive: true, archiveRetention: 3 },
  }));
  staleMountPoint = path.join(dataDir, 'stale-mount');
  mockSmbMountPoint = path.join(dataDir, 'mock-mounted-smb');
  mockUsbMountPoint = path.join(dataDir, 'mock-mounted-usb');
  readonlyMountPoint = '/proc';
  const mockBinDir = path.join(dataDir, 'bin');
  await mkdir(mockBinDir);
  await writeFile(
    path.join(mockBinDir, 'findmnt'),
    '#!/bin/sh\ncase " $* " in\n  *" --target "*) printf "/dev/mapper/astra29487-lv_root\\n"; exit 0 ;;\n  *" --mountpoint $MOCK_SMB_MOUNTPOINT "*) printf "//files.example.local/backups cifs rw,iocharset=utf8,file_mode=0700,dir_mode=0700,username=mock-user,password=mock-secret,credentials=/mock/credentials\\n"; exit 0 ;;\n  *" --mountpoint $MOCK_STALE_MOUNTPOINT "*) printf "//files.example.local/backups cifs rw,file_mode=0700,dir_mode=0700\\n"; exit 0 ;;\n  *" --mountpoint $MOCK_READONLY_MOUNTPOINT "*) printf "//files.example.local/backups cifs rw,iocharset=utf8,file_mode=0700,dir_mode=0700\\n"; exit 0 ;;\n  *" --mountpoint "*) exit 1 ;;\n  *) exit 2 ;;\nesac\n',
    { mode: 0o755 },
  );
  await writeFile(path.join(mockBinDir, 'mount.cifs'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$MOUNT_CIFS_ARGS_LOG"\nexit 0\n', { mode: 0o755 });
  await writeFile(path.join(mockBinDir, 'umount'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(path.join(mockBinDir, 'sfdisk'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$SFDISK_ARGS_LOG"\ncat > "$SFDISK_INPUT_LOG"\nexit 0\n', { mode: 0o755 });
  await writeFile(path.join(mockBinDir, 'udevadm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(path.join(mockBinDir, 'mkfs.ntfs'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$MKFS_NTFS_ARGS_LOG"\nexit 0\n', { mode: 0o755 });
  await writeFile(
    path.join(mockBinDir, 'smbclient'),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then printf "mock smbclient 1.0\\n"; exit 0; fi\nif [ -f "$(dirname "$0")/smbclient-interface-error" ]; then printf "ERROR: Could not determine network interfaces, you must use a interfaces config line\\n" >&2; exit 1; fi\nexit 0\n',
    { mode: 0o755 },
  );
  await writeFile(path.join(mockBinDir, 'lsblk'), '#!/bin/sh\nprintf "%s\\n" "$MOCK_LSBLK_JSON"\n', { mode: 0o755 });
  await writeFile(
    path.join(mockBinDir, 'sshpass'),
    '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    -f|-p|-o) shift 2 ;;\n    ssh) shift ;;\n    *) shift; exec bash -c "$1" ;;\n  esac\ndone\nexit 2\n',
    { mode: 0o755 },
  );
  await writeFile(path.join(mockBinDir, 'systemctl'), '#!/bin/sh\nif [ "$1" = "--version" ]; then printf "systemd 1.0\\n"; elif [ "$1" = "is-system-running" ]; then printf "running\\n"; fi\nexit 0\n', { mode: 0o755 });
  await writeFile(
    path.join(mockBinDir, 'rsync'),
    `#!/bin/sh
printf "%s\\n" "$@" > "$RSYNC_ARGS_LOG"
printf "%s\\n" "$LC_ALL" "$LANG" > "$RSYNC_LOCALE_LOG"
printf 'rsync\\n' >> "$RSYNC_INVOCATIONS_LOG"
if [ -f "$RSYNC_WAIT_FLAG" ]; then exec sleep 30; fi
if [ -f "$RSYNC_TRANSIENT_FLAG" ] && [ ! -f "$RSYNC_TRANSIENT_DONE_FLAG" ]; then
    : > "$RSYNC_TRANSIENT_DONE_FLAG"
    printf 'rsync: [sender] write error: Connection reset by peer (104)\\n' >&2
    exit 10
fi
if [ -f "$RSYNC_ERROR_FLAG" ]; then
    printf 'rsync: [generator] recv_generator: mkdir "%s": Invalid argument (22)\\n' "$RSYNC_ERROR_PATH" >&2
    printf 'stderr-start-marker\\n' >&2
  i=0
    while [ "$i" -lt 5000 ]; do
      printf "stderr diagnostic line %s\\n" "$i" >&2
    i=$((i + 1))
  done
    printf 'stderr-end-marker\\n' >&2
  exit 23
fi
restore=0
verification=0
previous=''
source_arg=''
for arg in "$@"; do
  if [ "$arg" = "--checksum" ]; then verification=1; fi
done
for arg in "$@"; do
  if [ "$arg" = "--itemize-changes" ] && [ "$verification" -eq 0 ]; then
    if [ -f "$RSYNC_CHANGED_DELETION_FLAG" ]; then printf "*deleting changed-file.txt\\n"; else printf "*deleting old-file.txt\\n"; fi
  fi
  if [ "$arg" = "--no-links" ]; then restore=1; fi
  source_arg=$previous
  previous=$arg
done
if [ "$verification" -eq 1 ]; then
  if [ -f "$RSYNC_VERIFY_MISMATCH_FLAG" ]; then
    printf '>f+++++++++ payload.txt\\n'
  else
    metadata_options_missing=0
    for expected in --no-perms --no-owner --no-group --no-times --no-acls --no-xattrs; do
      found=0
      for arg in "$@"; do [ "$arg" = "$expected" ] && found=1; done
      if [ "$found" -eq 0 ]; then metadata_options_missing=1; fi
    done
    if [ "$metadata_options_missing" -eq 1 ]; then printf '.f...pog... metadata-only.txt\\n'; fi
  fi
  if [ -f "$RSYNC_SKIP_NONREGULAR_FLAG" ]; then printf 'skipping non-regular file "slideshow"\\n'; fi
  exit 0
fi
if [ "$restore" -eq 1 ]; then
  if [ -d "$source_arg" ]; then cp -a "$source_arg/." "$previous"; else cp -a "$source_arg" "$previous"; fi
fi
if [ -f "$RSYNC_PROGRESS_FLAG" ]; then
  sleep 0.2
  printf " 10%%\\r" >&2
  sleep 0.2
  printf " 35%%\\r" >&2
  sleep 0.2
  printf " 80%%\\r" >&2
  sleep 0.2
  printf "100%%\\r" >&2
  sleep 0.2
else
  printf " 50%%\\r" >&2
fi
printf "Number of files: 1\\nTotal file size: 0 bytes\\nTotal transferred file size: 123 bytes\\n"
`,
    { mode: 0o755 },
  );
  await writeFile(
    path.join(mockBinDir, 'tar'),
    '#!/bin/sh\nprintf "%s\\n" "$*" >> "$TAR_ARGS_LOG"\nif [ "$1" = "-tzf" ]; then\n  if [ -f "$TAR_VERIFY_ERROR_FLAG" ]; then printf \'tar: This does not look like a tar archive\\n\' >&2; exit 2; fi\n  exit 0\nfi\nif [ "$1" = "--compare" ]; then\n  if [ -f "$TAR_COMPARE_ERROR_FLAG" ]; then printf \'tar: ./payload.txt: Contents differ\\n\' >&2; exit 1; fi\n  exit 0\nfi\nif [ "$1" = "--no-same-owner" ]; then\n  if [ -f "$TAR_RESTORE_ERROR_FLAG" ]; then printf \'tar: test extraction failed\\n\' >&2; exit 2; fi\n  while [ "$#" -gt 0 ]; do\n    if [ "$1" = "-C" ]; then shift; printf \'restored from archive\\n\' > "$1/restored-from-archive.txt"; exit 0; fi\n    shift\n  done\n  exit 2\nfi\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-czf" ]; then\n    shift\n    if [ "$1" = "-" ]; then printf \'mock compressed archive\'; exit 0; fi\n    : > "$1"\n    if [ -f "$TAR_CHANGED_FLAG" ]; then printf \'tar: ./active.txt: file changed as we read it\\ntar: ./removed.txt: file removed before we read it\\ntar: Exiting with failure status due to previous errors\\n\' >&2; exit 1; fi\n    if [ -f "$TAR_OTHER_ERROR_FLAG" ]; then printf \'tar: ./active.txt: file changed as we read it\\ntar: ./missing.txt: No such file or directory\\n\' >&2; exit 1; fi\n    if [ -f "$TAR_DISK_FULL_FLAG" ]; then printf \'tar: .: Cannot write: No space left on device\\n\' >&2; exit 2; fi\n    exit 0\n  fi\n  shift\ndone\nexit 0\n',
    { mode: 0o755 },
  );
  await chmod(mockBinDir, 0o755);
  const tokenPath = path.join(dataDir, 'api-token');
  await writeFile(tokenPath, `${testToken}\n`, { mode: 0o600 });
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a test port.');
  await new Promise(resolve => probe.close(resolve));
  baseUrl = `http://127.0.0.1:${address.port}`;
  backend = spawn(process.execPath, [path.join(currentDir, 'index.js')], {
    env: {
      ...process.env,
      BACKUP_MANAGER_DATA_DIR: dataDir,
      BACKUP_MANAGER_PORT: String(address.port),
      BACKUP_MANAGER_API_TOKEN_FILE: tokenPath,
      RSYNC_ARGS_LOG: path.join(dataDir, 'rsync-args.txt'),
      RSYNC_CHANGED_DELETION_FLAG: path.join(dataDir, 'rsync-changed-deletion'),
      RSYNC_PROGRESS_FLAG: path.join(dataDir, 'rsync-progress'),
      RSYNC_ERROR_FLAG: path.join(dataDir, 'rsync-error'),
      RSYNC_WAIT_FLAG: path.join(dataDir, 'rsync-wait'),
      TAR_CHANGED_FLAG: path.join(dataDir, 'tar-changed'),
      TAR_VERIFY_ERROR_FLAG: path.join(dataDir, 'tar-verify-error'),
      TAR_COMPARE_ERROR_FLAG: path.join(dataDir, 'tar-compare-error'),
      TAR_RESTORE_ERROR_FLAG: path.join(dataDir, 'tar-restore-error'),
      TAR_OTHER_ERROR_FLAG: path.join(dataDir, 'tar-other-error'),
      TAR_DISK_FULL_FLAG: path.join(dataDir, 'tar-disk-full'),
      TAR_ARGS_LOG: path.join(dataDir, 'tar-args.txt'),
      MOUNT_CIFS_ARGS_LOG: path.join(dataDir, 'mount-cifs-args.txt'),
      SFDISK_ARGS_LOG: path.join(dataDir, 'sfdisk-args.txt'),
      SFDISK_INPUT_LOG: path.join(dataDir, 'sfdisk-input.txt'),
      MKFS_NTFS_ARGS_LOG: path.join(dataDir, 'mkfs-ntfs-args.txt'),
      RSYNC_LOCALE_LOG: path.join(dataDir, 'rsync-locale.txt'),
      RSYNC_INVOCATIONS_LOG: path.join(dataDir, 'rsync-invocations.txt'),
      RSYNC_TRANSIENT_FLAG: path.join(dataDir, 'rsync-transient'),
      RSYNC_TRANSIENT_DONE_FLAG: path.join(dataDir, 'rsync-transient-done'),
      RSYNC_VERIFY_MISMATCH_FLAG: path.join(dataDir, 'rsync-verify-mismatch'),
      RSYNC_SKIP_NONREGULAR_FLAG: path.join(dataDir, 'rsync-skip-nonregular'),
      RSYNC_ERROR_PATH: '/mock/destination/папка с ошибкой',
      MOCK_STALE_MOUNTPOINT: staleMountPoint,
      MOCK_SMB_MOUNTPOINT: mockSmbMountPoint,
      MOCK_LSBLK_JSON: JSON.stringify({
        blockdevices: [{
          name: 'sdb',
          path: '/dev/sdb',
          type: 'disk',
          size: 1000000,
          rm: false,
          tran: 'usb',
          ro: false,
          model: 'USB storage',
          serial: 'test-usb',
          mountpoints: [null],
          children: [{
            name: 'sdb1',
            type: 'part',
            fstype: 'exfat',
            mountpoints: [mockUsbMountPoint],
          }],
        }],
      }),
      MOCK_READONLY_MOUNTPOINT: readonlyMountPoint,
      PATH: `${mockBinDir}:${process.env.PATH || ''}`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let startupError = '';
  backend.stderr.setEncoding('utf8');
  backend.stderr.on('data', chunk => { startupError += chunk; });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (backend.exitCode !== null) throw new Error(`Backend exited during startup: ${startupError}`);
    try {
      const response = await apiRequest(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Backend did not start: ${startupError}`);
});

after(async () => {
  if (backend && backend.exitCode === null) {
    backend.kill();
    await new Promise(resolve => backend.once('exit', resolve));
  }
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test('API persists application data and protects SMB credentials', async () => {
  const configResponse = await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local',
      share: 'backups',
      username: 'backup-user',
      password: 'test-secret',
      domain: 'WORKGROUP',
      mountPoint: path.join(dataDir, 'mount'),
    }),
  });
  assert.equal(configResponse.status, 200);
  const returnedConfig = await configResponse.json();
  assert.equal(returnedConfig.password, '');
  assert.equal(returnedConfig.passwordConfigured, true);

  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Documents',
      sourcePath: path.resolve(dataDir, 'documents'),
      enabled: true,
      schedule: { type: 'daily', time: '02:30' },
    }),
  });
  assert.equal(jobResponse.status, 201);
  const job = await jobResponse.json();
  assert.equal(job.mode, 'sync');

  const scheduleResponse = await apiRequest(`${baseUrl}/api/jobs/${job.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false, schedule: { type: 'weekly', time: '04:15', dayOfWeek: 2 } }),
  });
  assert.equal(scheduleResponse.status, 200);
  const editResponse = await apiRequest(`${baseUrl}/api/jobs/${job.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Documents updated', sourcePath: path.resolve(dataDir, 'new-documents') }),
  });
  assert.equal(editResponse.status, 200);
  const editedJob = await editResponse.json();
  assert.equal(editedJob.name, 'Documents updated');
  assert.equal(editedJob.sourcePath, path.resolve(dataDir, 'new-documents'));

  const invalidSchedule = await apiRequest(`${baseUrl}/api/jobs/${job.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ schedule: { type: 'weekly', time: '25:99', dayOfWeek: 9 } }),
  });
  assert.equal(invalidSchedule.status, 400);

  const stateResponse = await apiRequest(`${baseUrl}/api/state`);
  const state = await stateResponse.json();
  assert.equal(typeof state.settings.smtpAvailable, 'boolean');
  assert.equal(state.settings.webhookAllowPrivateNetwork, false);
  if (!state.settings.smtpAvailable) {
    assert.match(state.settings.smtpUnavailableReason, /SMTP-уведомления отключены/);
    const testEmailResponse = await apiRequest(`${baseUrl}/api/settings/test-email`, { method: 'POST' });
    assert.equal(testEmailResponse.status, 501);
  }
  assert.ok(state.settings.excludePatterns.includes('*.desktop'));
  assert.equal(state.jobs.length, 3);
  assert.equal(state.jobs.find(item => item.id === 'legacy-sync')?.mode, 'sync');
  const migratedArchive = state.jobs.find(item => item.name === 'Legacy documents — архив');
  assert.equal(migratedArchive.mode, 'archive');
  assert.equal(migratedArchive.archiveRetention, 3);
  assert.equal(state.jobs[0].enabled, false);
  assert.equal(state.jobs.find(item => item.id === job.id)?.name, 'Documents updated');
  assert.equal(state.smbConfig.password, '');
  assert.equal(state.smbConfig.passwordConfigured, true);
  const persisted = await readFile(path.join(dataDir, 'state.json'), 'utf8');
  const persistedState = JSON.parse(persisted);
  assert.equal(persistedState.smbConfig.password, 'test-secret');
  assert.equal(persistedState.schemaVersion, 3);
  assert.equal('createArchive' in persistedState.settings, false);
  assert.ok(persistedState.settings.excludePatterns.includes('*.desktop'));

  const crossOrigin = await apiRequest(`${baseUrl}/api/state`, { headers: { Origin: 'http://attacker.example' } });
  assert.equal(crossOrigin.status, 403);
});

test('Webhook private-network opt-in is boolean and required for private URLs', async () => {
  const initialSettings = (await (await apiRequest(`${baseUrl}/api/state`)).json()).settings;
  const updateSettings = webhookAllowPrivateNetwork => apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...initialSettings,
      webhookEnabled: true,
      webhookUrl: 'http://192.168.10.25:8080/notify',
      webhookAllowPrivateNetwork,
    }),
  });

  try {
    assert.equal((await updateSettings(false)).status, 400);
    assert.equal((await updateSettings('yes')).status, 400);
    assert.equal((await updateSettings(true)).status, 200);
    const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    assert.equal(state.settings.webhookAllowPrivateNetwork, true);
  } finally {
    const response = await apiRequest(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(initialSettings),
    });
    assert.equal(response.status, 200);
  }
});

test('API rejects mutations without a JSON content type', async () => {
  const response = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    body: '{}',
  });
  assert.equal(response.status, 415);
});

test('state save queue continues after a failed write and reports the failure', async () => {
  const statePath = path.join(dataDir, 'state.json');
  const backupPath = path.join(dataDir, 'state-before-save-failure.json');
  await rename(statePath, backupPath);
  await mkdir(statePath);

  let failedResponse;
  try {
    failedResponse = await apiRequest(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        compression: false, deleteExtra: true, deleteDelay: false, verbose: false, inPlace: false,
        excludeLargeFiles: false, maxFileSizeMB: 50, excludePatterns: [...legacyExcludePatterns, '*.desktop'],
        bandwidthLimit: 0, retries: 1, notifyEmail: '', notifyOnError: true, notifyOnSuccess: false,
        logRetention: 30, parallelJobs: 1,
      }),
    });
  } finally {
    await rm(statePath, { recursive: true, force: true });
    await rename(backupPath, statePath);
  }
  assert.equal(failedResponse.status, 500);
  assert.match((await failedResponse.json()).error, /rename/);

  const recoveredResponse = await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      compression: false, deleteExtra: false, deleteDelay: false, verbose: false, inPlace: false,
      excludeLargeFiles: false, maxFileSizeMB: 50, excludePatterns: [...legacyExcludePatterns, '*.desktop'],
      bandwidthLimit: 0, retries: 1, notifyEmail: '', notifyOnError: true, notifyOnSuccess: true,
      logRetention: 30, parallelJobs: 1,
    }),
  });
  assert.equal(recoveredResponse.status, 200);
  const persistedState = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(persistedState.settings.deleteExtra, false);
  assert.equal(persistedState.settings.notifyLevel, 'all');
  assert.equal((await readdir(dataDir)).some(name => name.startsWith('state.json.') && name.endsWith('.tmp')), false);
});

test('job modes and retention limits are validated by the API', async () => {
  const invalidMode = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Invalid mode', sourcePath: path.join(dataDir, 'invalid-mode'),
      enabled: false, schedule: { type: 'manual' }, mode: 'unknown',
    }),
  });
  assert.equal(invalidMode.status, 400);

  const invalidRetention = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Invalid history', sourcePath: path.join(dataDir, 'invalid-history'),
      enabled: false, schedule: { type: 'manual' }, mode: 'history', historyRetention: 101,
    }),
  });
  assert.equal(invalidRetention.status, 400);

  const invalidRetentionDays = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Invalid retention days', sourcePath: path.join(dataDir, 'invalid-retention-days'),
      enabled: false, schedule: { type: 'manual' }, mode: 'archive', archiveRetentionDays: 3651,
    }),
  });
  assert.equal(invalidRetentionDays.status, 400);
});

test('API requires authentication when a token file is configured', async () => {
  const response = await fetch(`${baseUrl}/api/state`);
  assert.equal(response.status, 401);
});

test('SMB capacity is returned only for the already mounted configured share', async () => {
  await mkdir(mockSmbMountPoint);
  const machineRoot = path.join(mockSmbMountPoint, os.hostname());
  await mkdir(machineRoot, { recursive: true });
  const capacityFile = path.join(machineRoot, 'capacity-test.bin');
  await writeFile(capacityFile, Buffer.alloc(1234));
  const smbResponse = await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint: mockSmbMountPoint,
    }),
  });
  assert.equal(smbResponse.status, 200);
  const mountedSpace = await (await apiRequest(`${baseUrl}/api/smb/space`)).json();
  assert.equal(mountedSpace.available, true);
  assert.ok(mountedSpace.totalBytes > 0);
  assert.ok(mountedSpace.usedBytes >= 0);
  assert.ok(mountedSpace.freeBytes >= 0);
  assert.equal(mountedSpace.totalBytes, mountedSpace.usedBytes + mountedSpace.freeBytes);
  assert.equal(mountedSpace.machineName, os.hostname());
  assert.ok(mountedSpace.machineUsedBytes >= (await stat(capacityFile)).size);
  assert.ok(mountedSpace.machineUsedBytes <= (await stat(machineRoot)).size + (await stat(capacityFile)).size);
  const report = await (await apiRequest(`${baseUrl}/api/diagnostics`)).json();
  const mountCheck = report.checks.find(check => check.id === 'smb-mount');
  assert.match(mountCheck.details, /iocharset=utf8/);
  assert.match(mountCheck.details, /username=<скрыто>/);
  assert.doesNotMatch(mountCheck.details, /mock-secret|mock-user|\/mock\/credentials/);

  const unmountedPath = path.join(dataDir, 'unmounted-smb');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint: unmountedPath,
    }),
  });
  const unmountedSpace = await (await apiRequest(`${baseUrl}/api/smb/space`)).json();
  assert.deepEqual(unmountedSpace, { available: false });
  await assert.rejects(stat(unmountedPath), { code: 'ENOENT' });
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint: path.join(dataDir, 'mount'),
    }),
  });
});

test('diagnostics checks system requirements without creating an SMB mountpoint', async () => {
  const unmountedPath = path.join(dataDir, 'diagnostics-unmounted');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint: unmountedPath,
    }),
  });

  const response = await apiRequest(`${baseUrl}/api/diagnostics`);
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.ok(report.checkedAt);
  const checks = Object.fromEntries(report.checks.map(check => [check.id, check]));
  assert.equal(checks.os.status, 'ok');
  assert.equal(checks.rsync.status, 'ok');
  assert.equal(checks.tar.status, 'ok');
  assert.equal(checks.smbclient.status, 'ok');
  assert.equal(checks['mount-cifs'].status, 'ok');
  assert.equal(checks.systemd.status, 'ok');
  assert.equal(checks['smb-config'].status, 'ok');
  assert.equal(checks['smb-access'].status, 'ok');
  assert.equal(checks['local-storage'].status, 'ok');
  assert.equal(checks['smb-mount'].status, 'warning');
  assert.equal(checks['smb-storage'].status, 'warning');
  assert.ok(checks['local-storage'].capacity.freeBytes > 0);
  await assert.rejects(stat(unmountedPath), { code: 'ENOENT' });
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint: path.join(dataDir, 'mount'),
    }),
  });
});

test('diagnostics reports an informational notice when smbclient cannot determine local network interfaces', async () => {
  const previousSmbConfig = (await (await apiRequest(`${baseUrl}/api/state`)).json()).smbConfig;
  const smbResponse = await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint: mockSmbMountPoint,
    }),
  });
  assert.equal(smbResponse.status, 200);
  const interfaceErrorFlag = path.join(dataDir, 'bin', 'smbclient-interface-error');
  await writeFile(interfaceErrorFlag, '');
  try {
    const response = await apiRequest(`${baseUrl}/api/diagnostics`);
    assert.equal(response.status, 200);
    const report = await response.json();
    const smbAccess = report.checks.find(check => check.id === 'smb-access');
    assert.equal(smbAccess.status, 'info');
    assert.match(smbAccess.message, /не влияет на подключение заданий через CIFS/);
    assert.match(smbAccess.message, /не подтверждена/);
    assert.equal(smbAccess.details, undefined);
  } finally {
    await rm(interfaceErrorFlag, { force: true });
    if (previousSmbConfig.server && previousSmbConfig.share && previousSmbConfig.username) {
      const restoreResponse = await apiRequest(`${baseUrl}/api/smb`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...previousSmbConfig, password: '' }),
      });
      assert.equal(restoreResponse.status, 200);
    }
  }
});

test('large-file transfer limit is disabled by default with a 50 MB threshold', async () => {
  const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
  assert.equal(state.settings.excludeLargeFiles, false);
  assert.equal(state.settings.maxFileSizeMB, 50);
});

test('update status is idle before an update is requested', async () => {
  const status = await (await apiRequest(`${baseUrl}/api/updates/status`)).json();
  assert.deepEqual(status, { status: 'idle' });
});

test('local directory picker lists directories and resolves symlink paths', async () => {
  const pickerRoot = path.join(dataDir, 'picker-root');
  await mkdir(path.join(pickerRoot, 'Documents'), { recursive: true });
  await writeFile(path.join(pickerRoot, 'file.txt'), 'not a directory');
  const symlinkPath = path.join(dataDir, 'picker-link');
  await symlink(path.join(pickerRoot, 'Documents'), symlinkPath);

  const listingResponse = await apiRequest(`${baseUrl}/api/directories?path=${encodeURIComponent(pickerRoot)}`);
  assert.equal(listingResponse.status, 200);
  const listing = await listingResponse.json();
  assert.equal(listing.path, pickerRoot);
  assert.deepEqual(listing.directories.map(directory => directory.name), ['Documents']);
  assert.equal((await apiRequest(`${baseUrl}/api/directories?path=relative`)).status, 400);
  const symlinkResponse = await apiRequest(`${baseUrl}/api/directories?path=${encodeURIComponent(symlinkPath)}`);
  assert.equal(symlinkResponse.status, 200);
  assert.equal((await symlinkResponse.json()).path, path.join(pickerRoot, 'Documents'));

  const createdDirectoryPath = path.join(pickerRoot, 'New folder');
  const createResponse = await apiRequest(`${baseUrl}/api/directories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: createdDirectoryPath }),
  });
  assert.equal(createResponse.status, 200);
  assert.deepEqual(await createResponse.json(), { path: createdDirectoryPath });
  assert.equal((await stat(createdDirectoryPath)).isDirectory(), true);

  assert.equal((await apiRequest(`${baseUrl}/api/directories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: createdDirectoryPath }),
  })).status, 409);
});

test('direct-copy source size calculates regular files in selected directories', async () => {
  const sourceRoot = path.join(dataDir, 'direct-copy-source');
  await mkdir(path.join(sourceRoot, 'nested'), { recursive: true });
  await mkdir(path.join(sourceRoot, '.cache'), { recursive: true });
  await mkdir(path.join(sourceRoot, 'lost+found'), { recursive: true });
  await mkdir(path.join(sourceRoot, 'thinclient_drives'), { recursive: true });
  await writeFile(path.join(sourceRoot, 'small.bin'), Buffer.alloc(128));
  await writeFile(path.join(sourceRoot, 'nested', 'large.bin'), Buffer.alloc(512));
  await writeFile(path.join(sourceRoot, '.cache', 'cached.bin'), Buffer.alloc(1024));
  await writeFile(path.join(sourceRoot, 'nested', 'unfinished.tmp'), Buffer.alloc(2048));
  await writeFile(path.join(sourceRoot, 'lost+found', 'recovered.bin'), Buffer.alloc(4096));
  await writeFile(path.join(sourceRoot, 'thinclient_drives', 'redirected-drive.bin'), Buffer.alloc(8192));

  const thinclientDrivesPath = path.join(sourceRoot, 'thinclient_drives');
  await chmod(thinclientDrivesPath, 0);
  try {
    const response = await apiRequest(`${baseUrl}/api/direct-copy/source-size`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: [sourceRoot] }),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.files, 2);
    assert.equal(result.bytes, 640);
  } finally {
    await chmod(thinclientDrivesPath, 0o700);
  }
});

test('direct-copy size and SSH/USB transfers apply configured exclusion masks', async () => {
  const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
  const originalSettings = state.settings;
  const settings = { ...originalSettings, excludePatterns: ['custom-copy-ignore-*'] };
  const settingsResponse = await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
  assert.equal(settingsResponse.status, 200);

  const sourcePath = path.join(dataDir, 'direct-copy-configured-excludes');
  const sshDestination = path.join(dataDir, 'ssh-exclusion-destination');
  try {
    await mkdir(mockUsbMountPoint, { recursive: true });
    await mkdir(path.join(sourcePath, 'custom-copy-ignore-private'), { recursive: true });
    await mkdir(path.join(sourcePath, 'visible-nested'), { recursive: true });
    await writeFile(path.join(sourcePath, 'keep.txt'), 'keep');
    await writeFile(path.join(sourcePath, 'custom-copy-ignore-private', 'skip.txt'), 'skip this');
    await writeFile(path.join(sourcePath, 'visible-nested', 'nested.txt'), 'nested');

    const sizeResponse = await apiRequest(`${baseUrl}/api/direct-copy/source-size`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: [sourcePath] }),
    });
    assert.equal(sizeResponse.status, 200);
    assert.deepEqual(await sizeResponse.json(), { bytes: 10, files: 2 });

    for (const [endpoint, body] of [
      ['/api/direct-copy/usb/copy', { sources: [sourcePath], device: '/dev/sdb' }],
      ['/api/direct-copy/ssh', {
        sources: [sourcePath],
        host: 'files.example.local',
        username: 'backup-user',
        password: 'test-secret',
        destination: sshDestination,
      }],
    ]) {
      await writeFile(path.join(dataDir, 'rsync-args.txt'), '');
      await writeFile(path.join(dataDir, 'rsync-invocations.txt'), '');
      const startResponse = await apiRequest(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(startResponse.status, 202);
      const started = await startResponse.json();
      let status = started;
      for (let attempt = 0; attempt < 50 && status.status === 'running'; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 20));
        status = await (await apiRequest(`${baseUrl}/api/direct-copy/status?id=${started.id}`)).json();
      }
      assert.equal(status.status, 'success', status.message);
      const rsyncArgs = (await readFile(path.join(dataDir, 'rsync-args.txt'), 'utf8')).trim().split('\n');
      assert.ok(rsyncArgs.includes('--exclude=custom-copy-ignore-*'));
      assert.equal((await readFile(path.join(dataDir, 'rsync-invocations.txt'), 'utf8')).trim().split('\n').length, 2);
    }
  } finally {
    await apiRequest(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(originalSettings),
    });
    await rm(sshDestination, { recursive: true, force: true });
  }
});

test('USB device listing includes USB disks with RM=false and partition mountpoints', async () => {
  await mkdir(mockUsbMountPoint, { recursive: true });
  const response = await apiRequest(`${baseUrl}/api/direct-copy/usb/devices`);
  assert.equal(response.status, 200);
  const { devices } = await response.json();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].path, '/dev/sdb');
  assert.equal(devices[0].filesystem, 'exfat');
  assert.deepEqual(devices[0].mountPoints, [mockUsbMountPoint]);
});

test('USB NTFS formatting creates a GPT partition and formats that partition', { skip: process.getuid?.() !== 0 }, async () => {
  const response = await apiRequest(`${baseUrl}/api/direct-copy/usb/format`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device: '/dev/sdb', confirmName: 'sdb', format: 'ntfs', volumeLabel: 'Backup-Manager' }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(
    (await readFile(path.join(dataDir, 'sfdisk-args.txt'), 'utf8')).trim().split('\n'),
    ['--wipe', 'always', '--wipe-partitions', 'always', '--label', 'gpt', '/dev/sdb'],
  );
  assert.equal(
    await readFile(path.join(dataDir, 'sfdisk-input.txt'), 'utf8'),
    ', , EBD0A0A2-B9E5-4433-87C0-68B6B72699C7\n',
  );
  assert.deepEqual(
    (await readFile(path.join(dataDir, 'mkfs-ntfs-args.txt'), 'utf8')).trim().split('\n'),
    ['-f', '-L', 'Backup-Manager', '/dev/sdb1'],
  );
});

test('USB copy uses portable options for exFAT and skips metadata and symlinks', async () => {
  const sourcePath = path.join(dataDir, 'usb-copy-source');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'payload.txt'), 'USB backup');
  await mkdir(mockUsbMountPoint, { recursive: true });
  await writeFile(path.join(dataDir, 'rsync-args.txt'), '');
  const skipNonRegularFlag = path.join(dataDir, 'rsync-skip-nonregular');
  await writeFile(skipNonRegularFlag, '');

  try {
    const startResponse = await apiRequest(`${baseUrl}/api/direct-copy/usb/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sources: [sourcePath], device: '/dev/sdb' }),
    });
    assert.equal(startResponse.status, 202);
    const started = await startResponse.json();
    let status = started;
    for (let attempt = 0; attempt < 50 && status.status === 'running'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
      status = await (await apiRequest(`${baseUrl}/api/direct-copy/status?id=${started.id}`)).json();
    }
    assert.equal(status.status, 'success', status.message);
    const rsyncArgs = (await readFile(path.join(dataDir, 'rsync-args.txt'), 'utf8')).trim().split('\n');
    assert.ok(rsyncArgs.includes('-rt'));
    assert.ok(!rsyncArgs.includes('-aHAX'));
    assert.ok(!rsyncArgs.includes('--numeric-ids'));
    assert.ok(rsyncArgs.includes('--no-links'));
  } finally {
    await rm(skipNonRegularFlag, { force: true });
  }
});

test('SSH destination check accepts a writable path containing spaces and quotes', async () => {
  const destination = path.join(dataDir, "ssh destination's parent");
  try {
    const response = await apiRequest(`${baseUrl}/api/direct-copy/ssh/check-destination`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: 'files.example.local',
        username: 'backup-user',
        password: 'test-secret',
        destination,
      }),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.destination, path.join(destination, os.hostname()));
    await stat(result.destination);
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
});

test('backup treats a directory on the root filesystem as an unmounted mountpoint', async () => {
  const sourcePath = path.join(dataDir, 'documents');
  await mkdir(sourcePath);
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Mountpoint check',
      sourcePath,
      enabled: false,
      schedule: { type: 'manual' },
    }),
  });
  assert.equal(jobResponse.status, 201);
  const job = await jobResponse.json();

  const runResponse = await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' });
  assert.equal(runResponse.status, 202);

  let finalStatus;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const stateResponse = await apiRequest(`${baseUrl}/api/state`);
    const state = await stateResponse.json();
    finalStatus = state.jobs.find(item => item.id === job.id)?.lastStatus;
    if (finalStatus === 'success' || finalStatus === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(finalStatus, 'success');
  const completedJob = (await (await apiRequest(`${baseUrl}/api/state`)).json()).jobs.find(item => item.id === job.id);
  assert.equal(completedJob.verificationStatus, 'success');

  const mountArgs = (await readFile(path.join(dataDir, 'mount-cifs-args.txt'), 'utf8')).trim().split('\n');
  assert.ok(mountArgs.some(argument => argument.includes('iocharset=utf8,file_mode=0700,dir_mode=0700,_netdev')));

  const rsyncArgs = (await readFile(path.join(dataDir, 'rsync-args.txt'), 'utf8')).trim().split('\n');
  assert.ok(rsyncArgs.includes('--no-links'));
  assert.ok(rsyncArgs.includes('--no-devices'));
  assert.ok(rsyncArgs.includes('--no-specials'));
  assert.ok(!rsyncArgs.includes('--inplace'));
  assert.ok(rsyncArgs.includes('--one-file-system'));
  assert.ok(!rsyncArgs.some(argument => argument.startsWith('--max-size=')));
  assert.ok(rsyncArgs.includes('--exclude=.*'));
  assert.ok(rsyncArgs.includes('--exclude=/thinclient_drives/***'));
  assert.ok(rsyncArgs.includes('--exclude=.~lock.*'));
  assert.ok(rsyncArgs.includes('--exclude=~$*'));
  for (const pattern of [
    '--exclude=*.tmp',
    '--exclude=*.desktop',
    '--exclude=*.tmp.*',
    '--exclude=*.temp',
    '--exclude=*.temp.*',
    '--exclude=*.swp',
    '--exclude=*.swo',
    '--exclude=*.swx',
    '--exclude=*.part',
    '--exclude=*.partial',
    '--exclude=*.crdownload',
    '--exclude=*.download',
    '--exclude=*~',
    '--exclude=~$*',
    '--exclude=#*#',
  ]) {
    assert.ok(rsyncArgs.includes(pattern), `Missing temporary-file exclusion: ${pattern}`);
  }
  assert.equal(rsyncArgs.at(-1), `${path.join(dataDir, 'mount', os.hostname(), 'Mountpoint check')}${path.sep}`);
});

test('backup verifies copied file contents and marks checksum mismatches as errors', async () => {
  const sourcePath = path.join(dataDir, 'integrity-source');
  const mountPoint = path.join(dataDir, 'integrity-mount');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'payload.txt'), 'backup payload');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Integrity check', sourcePath, enabled: false, schedule: { type: 'manual' },
    }),
  });
  const job = await jobResponse.json();
  assert.equal(job.verificationStatus, 'not-run');

  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
  let state;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    const completed = state.jobs.find(item => item.id === job.id);
    if (completed?.lastStatus === 'success' && completed.verificationStatus === 'success') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.jobs.find(item => item.id === job.id)?.verificationStatus, 'success');
  assert.ok(state.logs.some(log =>
    log.level === 'success' && log.jobName === job.name && log.message.includes('Проверка целостности пройдена')));

  await writeFile(path.join(dataDir, 'rsync-verify-mismatch'), '');
  try {
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      const completed = state.jobs.find(item => item.id === job.id);
      if (completed?.lastStatus === 'error' && completed.verificationStatus === 'error') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'error');
    assert.equal(state.jobs.find(item => item.id === job.id)?.verificationStatus, 'error');
    assert.ok(state.logs.some(log =>
      log.level === 'error' && log.jobName === job.name &&
      log.message.includes('Проверка целостности не пройдена') && log.message.includes('payload.txt')));
  } finally {
    await rm(path.join(dataDir, 'rsync-verify-mismatch'), { force: true });
  }
});

test('backup publishes incremental rsync progress before completing', async () => {
  const sourcePath = path.join(dataDir, 'progress-source');
  const mountPoint = path.join(dataDir, 'progress-mount');
  const progressFlag = path.join(dataDir, 'rsync-progress');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'payload.txt'), 'backup payload');
  await writeFile(progressFlag, '');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Progress check', sourcePath, enabled: false, schedule: { type: 'manual' },
    }),
  });
  const job = await jobResponse.json();
  const observedProgress = new Set();

  try {
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    let completedJob;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      completedJob = state.jobs.find(item => item.id === job.id);
      if (completedJob?.progress != null) observedProgress.add(completedJob.progress);
      if (completedJob?.lastStatus === 'success' || completedJob?.lastStatus === 'error') break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }

    assert.equal(completedJob?.lastStatus, 'success');
    for (const progress of [0, 10, 35, 80, 100]) {
      assert.ok(observedProgress.has(progress), `Expected to observe ${progress}% progress`);
    }
  } finally {
    await rm(progressFlag, { force: true });
  }
});

test('backup stops before rsync when the SMB UTF-8 filesystem probe fails', async () => {
  const sourcePath = path.join(dataDir, 'utf8-probe-source');
  await mkdir(sourcePath);
  const previousRsyncArgs = await readFile(path.join(dataDir, 'rsync-args.txt'), 'utf8');
  const smbResponse = await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local',
      share: 'backups',
      username: 'backup-user',
      password: '',
      domain: 'WORKGROUP',
      mountPoint: readonlyMountPoint,
    }),
  });
  assert.equal(smbResponse.status, 200);

  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'UTF-8 probe failure',
      sourcePath,
      enabled: false,
      schedule: { type: 'manual' },
    }),
  });
  assert.equal(jobResponse.status, 201);
  const job = await jobResponse.json();
  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);

  let state;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'error');
  assert.equal(await readFile(path.join(dataDir, 'rsync-args.txt'), 'utf8'), previousRsyncArgs);
  const errorLog = state.logs.find(log => log.level === 'error' && log.jobName === job.name);
  assert.match(errorLog.message, /Проверка UTF-8 SMB не пройдена/);
  assert.match(errorLog.message, /тестовый каталог с русским именем/);
});

test('backup rejects an existing SMB mount with incompatible options', async () => {
  const sourcePath = path.join(dataDir, 'stale-mount-source');
  await mkdir(sourcePath);
  await mkdir(staleMountPoint);
  const smbResponse = await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local',
      share: 'backups',
      username: 'backup-user',
      password: '',
      domain: 'WORKGROUP',
      mountPoint: staleMountPoint,
    }),
  });
  assert.equal(smbResponse.status, 200);

  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Stale mountpoint check',
      sourcePath,
      enabled: false,
      schedule: { type: 'manual' },
    }),
  });
  assert.equal(jobResponse.status, 201);
  const job = await jobResponse.json();

  const runResponse = await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' });
  assert.equal(runResponse.status, 202);

  let finalStatus;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const stateResponse = await apiRequest(`${baseUrl}/api/state`);
    const state = await stateResponse.json();
    finalStatus = state.jobs.find(item => item.id === job.id)?.lastStatus;
    if (finalStatus === 'success' || finalStatus === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(finalStatus, 'error');
  assert.equal((await stat(staleMountPoint)).isDirectory(), true);
});

test('dry-run reports deletions and passes delete-delay to rsync', async () => {
  const sourcePath = path.join(dataDir, 'dry-run-source');
  const mountPoint = path.join(dataDir, 'dry-run-mount');
  await mkdir(sourcePath);
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const settingsResponse = await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      compression: false, deleteExtra: true, deleteDelay: true, verbose: false, inPlace: false,
      excludeLargeFiles: true, maxFileSizeMB: 25,
      excludePatterns: [], bandwidthLimit: 0, retries: 1,
      notifyEmail: '', notifyOnError: true, notifyOnSuccess: false, logRetention: 30, parallelJobs: 1,
    }),
  });
  assert.equal(settingsResponse.status, 200);
  assert.equal((await settingsResponse.json()).maxFileSizeMB, 25);

  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Dry run', sourcePath, enabled: false, schedule: { type: 'manual' } }),
  });
  const job = await jobResponse.json();
  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/dry-run`, { method: 'POST' })).status, 202);

  let state;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.logs.some(log => log.jobName === job.name && log.message.includes('Будут удалены'))) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'never');
  assert.match(state.logs.find(log => log.jobName === job.name && log.message.includes('Будут удалены')).message, /old-file\.txt/);
  const estimate = state.jobs.find(item => item.id === job.id)?.storageEstimate;
  assert.equal(estimate.transferredBytes, 123);
  assert.equal(estimate.versionBytes, 0);
  assert.equal(estimate.additionalBytes, 123);
  assert.match(state.logs.find(log => log.jobName === job.name && log.message.includes('Оценка места')).message, /передача около 123 Б/);
  const args = (await readFile(path.join(dataDir, 'rsync-args.txt'), 'utf8')).trim().split('\n');
  assert.ok(args.includes('--dry-run'));
  assert.ok(args.includes('--itemize-changes'));
  assert.ok(args.includes('--delete-delay'));
  assert.ok(args.includes('--max-size=25MB'));

  await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      compression: false, deleteExtra: false, deleteDelay: false, verbose: false, inPlace: false,
      excludeLargeFiles: true, maxFileSizeMB: 25,
      excludePatterns: [], bandwidthLimit: 0, retries: 1,
      notifyEmail: '', notifyOnError: true, notifyOnSuccess: false, logRetention: 30, parallelJobs: 1,
    }),
  });
});

test('archive dry-run measures compressed output without creating a remote archive', async () => {
  const sourcePath = path.join(dataDir, 'archive-estimate-source');
  const mountPoint = path.join(dataDir, 'archive-estimate-mount');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'payload.txt'), 'archive estimate');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Archive estimate', sourcePath, enabled: false, schedule: { type: 'manual' },
      mode: 'archive', archiveRetention: 1,
    }),
  });
  const job = await jobResponse.json();
  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/dry-run`, { method: 'POST' })).status, 202);

  let state;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.jobs.find(item => item.id === job.id)?.storageEstimate) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const estimate = state.jobs.find(item => item.id === job.id)?.storageEstimate;
  assert.equal(estimate.versionBytes, 10);
  assert.equal(estimate.additionalBytes, estimate.versionBytes);
  assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'never');
  const archiveDirectory = path.join(mountPoint, os.hostname(), 'archives', `${job.name}-${job.id.slice(0, 8)}`);
  await assert.rejects(readdir(archiveDirectory), { code: 'ENOENT' });
});

test('mass deletions require manual confirmation and are rechecked before continuing', async () => {
  const sourcePath = path.join(dataDir, 'mass-delete-source');
  const destination = path.join(mockSmbMountPoint, os.hostname(), 'Mass delete');
  await mkdir(sourcePath, { recursive: true });
  await mkdir(destination, { recursive: true });
  await Promise.all(['old-file.txt', 'keep-a.txt', 'keep-b.txt', 'keep-c.txt'].map(name =>
    writeFile(path.join(destination, name), 'destination file'),
  ));
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint: mockSmbMountPoint,
    }),
  });
  await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      compression: false, deleteExtra: true, deleteDelay: true, verbose: false, inPlace: false,
      excludeLargeFiles: false, maxFileSizeMB: 50,
      excludePatterns: [], bandwidthLimit: 0, retries: 1,
      notifyEmail: '', notifyOnError: true, notifyOnSuccess: false, logRetention: 30, parallelJobs: 1,
    }),
  });
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Mass delete', sourcePath, enabled: false, schedule: { type: 'manual' } }),
  });
  const job = await jobResponse.json();
  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);

  let state;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'awaitingConfirmation') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const pendingJob = state.jobs.find(item => item.id === job.id);
  assert.equal(pendingJob.lastStatus, 'awaitingConfirmation');
  assert.equal(pendingJob.pendingDeletionApproval.deletionFileCount, 1);
  assert.equal(pendingJob.pendingDeletionApproval.destinationFileCount, 4);
  assert.ok(pendingJob.pendingDeletionApproval.percentage > 20);
  assert.ok(!('fingerprint' in pendingJob.pendingDeletionApproval));
  assert.match(state.logs.find(log => log.jobName === job.name && log.message.includes('ожидает подтверждения')).message, /old-file\.txt/);

  const changedDeletionFlag = path.join(dataDir, 'rsync-changed-deletion');
  await writeFile(changedDeletionFlag, '');
  const confirmResponse = await apiRequest(`${baseUrl}/api/jobs/${job.id}/confirm-deletion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: pendingJob.pendingDeletionApproval.token }),
  });
  assert.equal(confirmResponse.status, 202);

  let refreshedPendingJob;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    refreshedPendingJob = state.jobs.find(item => item.id === job.id);
    if (refreshedPendingJob?.lastStatus === 'awaitingConfirmation') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(refreshedPendingJob.lastStatus, 'awaitingConfirmation');
  assert.notEqual(refreshedPendingJob.pendingDeletionApproval.token, pendingJob.pendingDeletionApproval.token);
  assert.ok(refreshedPendingJob.pendingDeletionApproval.paths.includes('changed-file.txt'));

  const refreshedConfirmResponse = await apiRequest(`${baseUrl}/api/jobs/${job.id}/confirm-deletion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: refreshedPendingJob.pendingDeletionApproval.token }),
  });
  assert.equal(refreshedConfirmResponse.status, 202);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'success') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'success');
  assert.match(state.logs.find(log => log.jobName === job.name && log.message.includes('Фактически удалено')).message, /changed-file\.txt/);
  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/confirm-deletion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: refreshedPendingJob.pendingDeletionApproval.token }),
  })).status, 409);
  await rm(changedDeletionFlag, { force: true });

  const cancelSource = path.join(dataDir, 'cancel-delete-source');
  const cancelDestination = path.join(mockSmbMountPoint, os.hostname(), 'Cancel deletion');
  await mkdir(cancelSource, { recursive: true });
  await mkdir(cancelDestination, { recursive: true });
  await writeFile(path.join(cancelDestination, 'old-file.txt'), 'destination file');
  const cancelJobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Cancel deletion', sourcePath: cancelSource, enabled: false, schedule: { type: 'manual' } }),
  });
  const cancelJob = await cancelJobResponse.json();
  await apiRequest(`${baseUrl}/api/jobs/${cancelJob.id}/run`, { method: 'POST' });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.jobs.find(item => item.id === cancelJob.id)?.lastStatus === 'awaitingConfirmation') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const cancelPending = state.jobs.find(item => item.id === cancelJob.id).pendingDeletionApproval;
  assert.ok(cancelPending);
  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${cancelJob.id}/cancel-deletion`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: cancelPending.token }),
  })).status, 200);
  state = await (await apiRequest(`${baseUrl}/api/state`)).json();
  const cancelledJob = state.jobs.find(item => item.id === cancelJob.id);
  assert.equal(cancelledJob.lastStatus, 'never');
  assert.equal(cancelledJob.pendingDeletionApproval, undefined);

  const boundarySource = path.join(dataDir, 'boundary-delete-source');
  const boundaryDestination = path.join(mockSmbMountPoint, os.hostname(), 'Boundary delete');
  await mkdir(boundarySource, { recursive: true });
  await mkdir(boundaryDestination, { recursive: true });
  await Promise.all(['old-file.txt', 'keep-a.txt', 'keep-b.txt', 'keep-c.txt', 'keep-d.txt'].map(name =>
    writeFile(path.join(boundaryDestination, name), 'destination file'),
  ));
  const boundaryJobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Boundary delete', sourcePath: boundarySource, enabled: false, schedule: { type: 'manual' } }),
  });
  const boundaryJob = await boundaryJobResponse.json();
  await apiRequest(`${baseUrl}/api/jobs/${boundaryJob.id}/run`, { method: 'POST' });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.jobs.find(item => item.id === boundaryJob.id)?.lastStatus === 'success') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.jobs.find(item => item.id === boundaryJob.id)?.lastStatus, 'success');
  assert.equal(state.jobs.find(item => item.id === boundaryJob.id)?.pendingDeletionApproval, undefined);

  await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      compression: false, deleteExtra: false, deleteDelay: false, verbose: false, inPlace: false,
      excludeLargeFiles: false, maxFileSizeMB: 50,
      excludePatterns: [], bandwidthLimit: 0, retries: 1,
      notifyEmail: '', notifyOnError: true, notifyOnSuccess: false, logRetention: 30, parallelJobs: 1,
    }),
  });
});

test('stop terminates an active rsync job', async () => {
  const sourcePath = path.join(dataDir, 'stop-source');
  const mountPoint = path.join(dataDir, 'stop-mount');
  await mkdir(sourcePath);
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  await writeFile(path.join(dataDir, 'rsync-wait'), '');
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Stop test', sourcePath, enabled: false, schedule: { type: 'manual' } }),
  });
  const job = await jobResponse.json();
  try {
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'running') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/stop`, { method: 'POST' })).status, 202);
    let status;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      status = state.jobs.find(item => item.id === job.id)?.lastStatus;
      if (status === 'cancelled') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(status, 'cancelled');
  } finally {
    await rm(path.join(dataDir, 'rsync-wait'), { force: true });
  }
});

test('recovery lists and downloads files and rejects paths outside the machine root', async () => {
  const mountPoint = path.join(dataDir, 'recovery-mount');
  const smbResponse = await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  assert.equal(smbResponse.status, 200);
  const machineRoot = path.join(mountPoint, os.hostname());
  const emptyListing = await (await apiRequest(`${baseUrl}/api/recovery`)).json();
  assert.deepEqual(emptyListing.entries, []);
  await mkdir(path.join(machineRoot, 'Documents'), { recursive: true });
  await writeFile(path.join(machineRoot, 'Documents', 'readme.txt'), 'restorable');
  if (process.getuid?.() === 0) {
    await chown(path.join(machineRoot, 'Documents', 'readme.txt'), 65534, 65534);
  }
  const listingResponse = await apiRequest(`${baseUrl}/api/recovery`);
  assert.equal(listingResponse.status, 200);
  const listing = await listingResponse.json();
  assert.ok(listing.entries.some(entry => entry.name === 'Documents' && entry.type === 'directory'));
  const fileResponse = await apiRequest(`${baseUrl}/api/recovery/download?path=Documents%2Freadme.txt`);
  assert.equal(await fileResponse.text(), 'restorable');
  const restorePath = path.join(dataDir, 'restored-file');
  const restoreResponse = await apiRequest(`${baseUrl}/api/recovery/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'Documents/readme.txt', targetPath: restorePath }),
  });
  assert.equal(restoreResponse.status, 200);
  const restoreParentStats = await stat(dataDir);
  const restoredFileStats = await stat(restorePath);
  assert.equal(restoredFileStats.uid, restoreParentStats.uid);
  assert.equal(restoredFileStats.gid, restoreParentStats.gid);

  await mkdir(path.join(machineRoot, 'Private'), { recursive: true, mode: 0o700 });
  await writeFile(path.join(machineRoot, 'Private', 'secret.txt'), 'restored directory');
  if (process.getuid?.() === 0) {
    await chown(path.join(machineRoot, 'Private'), 65534, 65534);
    await chown(path.join(machineRoot, 'Private', 'secret.txt'), 65534, 65534);
  }
  const restoredDirectory = path.join(dataDir, 'restored-directory');
  const directoryRestoreResponse = await apiRequest(`${baseUrl}/api/recovery/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'Private', targetPath: restoredDirectory }),
  });
  assert.equal(directoryRestoreResponse.status, 200);
  const restoredDirectoryStats = await stat(restoredDirectory);
  const restoredNestedFileStats = await stat(path.join(restoredDirectory, 'secret.txt'));
  assert.equal(restoredDirectoryStats.uid, restoreParentStats.uid);
  assert.equal(restoredDirectoryStats.gid, restoreParentStats.gid);
  assert.equal(restoredNestedFileStats.uid, restoreParentStats.uid);
  assert.equal(restoredNestedFileStats.gid, restoreParentStats.gid);
  assert.equal(await readFile(path.join(restoredDirectory, 'secret.txt'), 'utf8'), 'restored directory');

  const archiveDirectory = path.join(machineRoot, 'Archives');
  await mkdir(archiveDirectory);
  const archivePath = path.join(archiveDirectory, 'backup.tar.gz');
  await writeFile(archivePath, 'test archive');
  const temporaryRestoreEntries = async () =>
    (await readdir(os.tmpdir())).filter(name => name.startsWith('backup-manager-restore-test-')).sort();
  const temporaryEntriesBefore = await temporaryRestoreEntries();
  for (const recoveryPath of ['Documents/readme.txt', 'Private', 'Archives/backup.tar.gz']) {
    const verifyResponse = await apiRequest(`${baseUrl}/api/recovery/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: recoveryPath }),
    });
    assert.equal(verifyResponse.status, 200);
    assert.deepEqual(await verifyResponse.json(), { ok: true });
  }
  assert.ok((await readFile(path.join(dataDir, 'tar-args.txt'), 'utf8')).includes('-xzf'));
  assert.deepEqual(await temporaryRestoreEntries(), temporaryEntriesBefore);

  await writeFile(path.join(dataDir, 'tar-restore-error'), '');
  try {
    const failedVerifyResponse = await apiRequest(`${baseUrl}/api/recovery/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'Archives/backup.tar.gz' }),
    });
    assert.equal(failedVerifyResponse.status, 500);
    assert.match((await failedVerifyResponse.json()).error, /test extraction failed/);
    assert.deepEqual(await temporaryRestoreEntries(), temporaryEntriesBefore);
  } finally {
    await rm(path.join(dataDir, 'tar-restore-error'), { force: true });
  }

  const nonEmptyTarget = path.join(dataDir, 'non-empty-restore');
  await mkdir(nonEmptyTarget);
  await writeFile(path.join(nonEmptyTarget, 'existing.txt'), 'keep');
  const conflictResponse = await apiRequest(`${baseUrl}/api/recovery/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: 'Documents/readme.txt', targetPath: nonEmptyTarget }),
  });
  assert.equal(conflictResponse.status, 409);
  assert.equal((await apiRequest(`${baseUrl}/api/recovery?path=..%2F..%2Fetc`)).status, 400);
});

test('recovery deletion removes files and directories but protects the machine root and symlinks', async () => {
  const mountPoint = path.join(dataDir, 'recovery-delete-mount');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const machineRoot = path.join(mountPoint, os.hostname());
  const nestedDirectory = path.join(machineRoot, 'Old backup');
  await mkdir(nestedDirectory, { recursive: true });
  await writeFile(path.join(nestedDirectory, 'data.txt'), 'old data');
  await writeFile(path.join(machineRoot, 'backup.tar.gz'), 'archive');
  await writeFile(path.join(machineRoot, 'standalone.txt'), 'file');

  for (const relativePath of ['Old backup', 'backup.tar.gz', 'standalone.txt']) {
    const response = await apiRequest(`${baseUrl}/api/recovery?path=${encodeURIComponent(relativePath)}`, {
      method: 'DELETE',
    });
    assert.equal(response.status, 202);
    const operation = await response.json();
    assert.equal(operation.status, 'running');
    let status = operation;
    for (let attempt = 0; attempt < 50 && status.status === 'running'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
      status = await (await apiRequest(`${baseUrl}/api/recovery/delete-status?id=${operation.id}`)).json();
    }
    assert.equal(status.status, 'success', status.message);
  }
  await assert.rejects(stat(nestedDirectory), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(machineRoot, 'backup.tar.gz')), { code: 'ENOENT' });
  await assert.rejects(stat(path.join(machineRoot, 'standalone.txt')), { code: 'ENOENT' });
  assert.equal((await apiRequest(`${baseUrl}/api/recovery?path=`, { method: 'DELETE' })).status, 400);
  assert.equal((await apiRequest(`${baseUrl}/api/recovery?path=..%2F..%2Fetc`, { method: 'DELETE' })).status, 400);

  const outsidePath = path.join(dataDir, 'outside-recovery-target');
  await writeFile(outsidePath, 'keep');
  await symlink(outsidePath, path.join(machineRoot, 'outside-link'));
  assert.equal((await apiRequest(`${baseUrl}/api/recovery?path=outside-link`, { method: 'DELETE' })).status, 400);
  assert.equal(await readFile(outsidePath, 'utf8'), 'keep');
});

test('archive jobs create archives independently and keep the configured newest copy', async () => {
  const sourcePath = path.join(dataDir, 'archive-source');
  const mountPoint = path.join(dataDir, 'archive-mount');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'payload.txt'), 'archive payload');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Archive test', sourcePath, enabled: false, schedule: { type: 'manual' },
      mode: 'archive', archiveRetention: 1,
    }),
  });
  const job = await jobResponse.json();
  assert.equal(job.mode, 'archive');

  for (let run = 1; run <= 2; run += 1) {
    if (run === 2) await new Promise(resolve => setTimeout(resolve, 1100));
    await rm(path.join(dataDir, 'rsync-args.txt'), { force: true });
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    let completed = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      const archiveSuccesses = state.logs.filter(log => log.jobName === job.name && log.message.includes('Архивное резервирование завершено.'));
      if (archiveSuccesses.length >= run) {
        completed = state.jobs.find(item => item.id === job.id)?.lastStatus === 'success';
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(completed, `Archive run ${run} did not complete successfully.`);
  }
  await assert.rejects(readFile(path.join(dataDir, 'rsync-args.txt')), { code: 'ENOENT' });
  const archiveJob = (await (await apiRequest(`${baseUrl}/api/state`)).json()).jobs.find(item => item.id === job.id);
  assert.equal(archiveJob.verificationStatus, 'success');
  const archiveDirectory = path.join(mountPoint, os.hostname(), 'archives', `${job.name}-${job.id.slice(0, 8)}`);
  const archives = (await readdir(archiveDirectory)).filter(name => name.endsWith('.tar.gz'));
  assert.equal(archives.length, 1);
  const tarArgs = await readFile(path.join(dataDir, 'tar-args.txt'), 'utf8');
  assert.ok(tarArgs.includes('-tzf'));
  assert.ok(tarArgs.includes('--compare'));
  const previousArchive = archives[0];
  await writeFile(path.join(dataDir, 'tar-changed'), '');
  try {
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    let completedWithWarning = false;
    for (let attempt = 0; attempt < 180; attempt += 1) {
      const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      const warning = state.logs.find(log => log.jobName === job.name && log.message.includes('Архив не создан'));
      if (warning) {
        completedWithWarning = warning.level === 'warning' &&
          warning.message.includes('./active.txt') &&
          warning.message.includes('./removed.txt') &&
          state.jobs.find(item => item.id === job.id)?.lastStatus === 'error';
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(completedWithWarning, 'The failed archive should report the changed and removed files.');
    let state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    assert.ok(state.logs.some(log => log.jobName === job.name && log.message.includes('Повтор 2/3')));
    assert.ok(state.logs.some(log => log.jobName === job.name && log.message.includes('Повтор 3/3')));
    const remaining = await readdir(archiveDirectory);
    assert.deepEqual(remaining.filter(name => name.endsWith('.tar.gz')), [previousArchive]);
    assert.ok(!remaining.some(name => name.endsWith('.tmp')));
    await rm(path.join(dataDir, 'tar-changed'), { force: true });
    for (const [flagName, message] of [
      ['tar-other-error', 'No such file or directory'],
      ['tar-disk-full', 'No space left on device'],
    ]) {
      const flagPath = path.join(dataDir, flagName);
      await writeFile(flagPath, '');
      await writeFile(path.join(dataDir, 'tar-args.txt'), '');
      try {
        assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
        let matchingError;
        for (let attempt = 0; attempt < 50; attempt += 1) {
          state = await (await apiRequest(`${baseUrl}/api/state`)).json();
          matchingError = state.logs.find(log =>
            log.level === 'error' && log.jobName === job.name && log.message.includes(message));
          if (matchingError) break;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.ok(
          matchingError,
          `Expected tar error ${message} to remain an error. Logs: ${JSON.stringify(state.logs.filter(log => log.jobName === job.name))}`,
        );
        assert.equal((await readFile(path.join(dataDir, 'tar-args.txt'), 'utf8')).trim().split('\n').length, 1);
        const remainingAfterError = await readdir(archiveDirectory);
        assert.deepEqual(remainingAfterError.filter(name => name.endsWith('.tar.gz')), [previousArchive]);
        assert.ok(!remainingAfterError.some(name => name.endsWith('.tmp')));
      } finally {
        await rm(flagPath, { force: true });
      }
    }
  } finally {
    await rm(path.join(dataDir, 'tar-changed'), { force: true });
  }
});

test('archive retention removes expired versions after a verified new archive', async () => {
  const sourcePath = path.join(dataDir, 'archive-age-source');
  const mountPoint = path.join(dataDir, 'archive-age-mount');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'payload.txt'), 'new archive payload');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Age retention', sourcePath, enabled: false, schedule: { type: 'manual' },
      mode: 'archive', archiveRetention: 10, archiveRetentionDays: 1,
    }),
  });
  const job = await jobResponse.json();
  assert.equal(job.archiveRetentionDays, 1);
  const archiveDirectory = path.join(mountPoint, os.hostname(), 'archives', `${job.name}-${job.id.slice(0, 8)}`);
  await mkdir(archiveDirectory, { recursive: true });
  const expiredArchive = path.join(archiveDirectory, 'backup-2000-01-01.tar.gz');
  await writeFile(expiredArchive, 'expired');
  const oldDate = new Date('2000-01-01T00:00:00.000Z');
  await utimes(expiredArchive, oldDate, oldDate);

  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
  let state;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'success') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'success');
  await assert.rejects(readFile(expiredArchive), { code: 'ENOENT' });
  assert.equal((await readdir(archiveDirectory)).filter(name => name.endsWith('.tar.gz')).length, 1);
});

test('archive verification failure preserves prior archives and removes only its temporary file', async () => {
  const sourcePath = path.join(dataDir, 'archive-verify-source');
  const mountPoint = path.join(dataDir, 'archive-verify-mount');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'payload.txt'), 'verified archive');
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Archive verification', sourcePath, enabled: false, schedule: { type: 'manual' },
      mode: 'archive', archiveRetention: 1,
    }),
  });
  const job = await jobResponse.json();
  assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
  let state;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'success') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'success');

  const archiveDirectory = path.join(mountPoint, os.hostname(), 'archives', `${job.name}-${job.id.slice(0, 8)}`);
  const previousArchive = (await readdir(archiveDirectory)).find(name => name.endsWith('.tar.gz'));
  await writeFile(path.join(dataDir, 'tar-verify-error'), '');
  try {
    await writeFile(path.join(dataDir, 'tar-args.txt'), '');
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'error') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'error');
    assert.equal(state.jobs.find(item => item.id === job.id)?.verificationStatus, 'error');
    const errorLog = state.logs.find(log => log.level === 'error' && log.jobName === job.name);
    assert.match(errorLog.message, /tar завершился с кодом 2/);
    assert.ok((await readFile(path.join(dataDir, 'tar-args.txt'), 'utf8')).includes('-tzf'));
    const remaining = await readdir(archiveDirectory);
    assert.deepEqual(remaining.filter(name => name.endsWith('.tar.gz')), [previousArchive]);
    assert.ok(!remaining.some(name => name.endsWith('.tmp')));
  } finally {
    await rm(path.join(dataDir, 'tar-verify-error'), { force: true });
  }

  await writeFile(path.join(dataDir, 'tar-compare-error'), '');
  try {
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'error') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(state.jobs.find(item => item.id === job.id)?.verificationStatus, 'error');
    const compareError = state.logs.find(log => log.level === 'error' && log.jobName === job.name);
    assert.match(compareError.message, /tar завершился с кодом 1/);
    assert.ok((await readFile(path.join(dataDir, 'tar-args.txt'), 'utf8')).includes('--compare'));
    const remaining = await readdir(archiveDirectory);
    assert.deepEqual(remaining.filter(name => name.endsWith('.tar.gz')), [previousArchive]);
    assert.ok(!remaining.some(name => name.endsWith('.tmp')));
  } finally {
    await rm(path.join(dataDir, 'tar-compare-error'), { force: true });
  }
});

test('history jobs preserve sync output and retain only the configured newest snapshots', async () => {
  const sourcePath = path.join(dataDir, 'history-source');
  const mountPoint = path.join(dataDir, 'history-mount');
  await mkdir(sourcePath);
  await writeFile(path.join(sourcePath, 'payload.txt'), 'first version');
  const settingsResponse = await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      compression: false, deleteExtra: false, verbose: false, inPlace: true, deleteDelay: false,
      excludeLargeFiles: false, maxFileSizeMB: 50, excludePatterns: ['.*'], bandwidthLimit: 0,
      retries: 1, notifyEmail: '', notifyOnError: true, notifyOnSuccess: false,
      logRetention: 30, parallelJobs: 1,
    }),
  });
  assert.equal(settingsResponse.status, 200);
  await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: '', domain: 'WORKGROUP', mountPoint,
    }),
  });
  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'History test', sourcePath, enabled: false, schedule: { type: 'manual' },
      mode: 'history', historyRetention: 2,
    }),
  });
  const job = await jobResponse.json();
  assert.equal(job.historyRetention, 2);

  for (let run = 1; run <= 3; run += 1) {
    if (run > 1) {
      await new Promise(resolve => setTimeout(resolve, 1100));
      await writeFile(path.join(sourcePath, 'payload.txt'), `version ${run}`);
    }
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    let completed = false;
    let latestState;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      latestState = await (await apiRequest(`${baseUrl}/api/state`)).json();
      const snapshots = latestState.logs.filter(log => log.jobName === job.name && log.message.includes('Снимок истории создан'));
      if (snapshots.length >= run) {
        completed = latestState.jobs.find(item => item.id === job.id)?.lastStatus === 'success';
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(completed, `History run ${run} did not complete successfully: ${JSON.stringify(latestState.logs.filter(log => log.jobName === job.name))}`);
  }

  const destination = path.join(mountPoint, os.hostname(), job.name);
  assert.equal(await readFile(path.join(destination, 'payload.txt'), 'utf8'), 'version 3');
  assert.ok(!(await readFile(path.join(dataDir, 'rsync-args.txt'), 'utf8')).split('\n').includes('--inplace'));
  const successfulState = await (await apiRequest(`${baseUrl}/api/state`)).json();
  const successfulHistoryJob = successfulState.jobs.find(item => item.id === job.id);
  assert.equal(successfulHistoryJob.syncStatus, 'success');
  assert.equal(successfulHistoryJob.historyStatus, 'success');
  const snapshotDirectory = path.join(mountPoint, os.hostname(), 'history', `${job.name}-${job.id.slice(0, 8)}`);
  const snapshots = (await readdir(snapshotDirectory)).filter(name => name.endsWith('.tar.gz'));
  assert.equal(snapshots.length, 2);

  await writeFile(path.join(dataDir, 'tar-changed'), '');
  try {
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);
    let failedSnapshot;
    for (let attempt = 0; attempt < 180; attempt += 1) {
      const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      failedSnapshot = state.jobs.find(item => item.id === job.id)?.lastStatus === 'partial' &&
        state.jobs.find(item => item.id === job.id)?.syncStatus === 'success' &&
        state.jobs.find(item => item.id === job.id)?.historyStatus === 'skipped' &&
        state.logs.some(log => log.jobName === job.name && log.message.includes('снимок истории не создан'));
      if (failedSnapshot) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(failedSnapshot, 'A failed snapshot should report partial success while preserving successful sync status.');
    assert.equal((await readdir(snapshotDirectory)).filter(name => name.endsWith('.tar.gz')).length, 2);
  } finally {
    await rm(path.join(dataDir, 'tar-changed'), { force: true });
  }
});

test('rsync retries transient SMB network failures and logs each attempt context', async () => {
  const sourcePath = path.join(dataDir, 'rsync-retry-source');
  const mountPoint = path.join(dataDir, 'rsync-retry-mount');
  await mkdir(sourcePath);
  await writeFile(path.join(dataDir, 'rsync-transient'), '');
  await rm(path.join(dataDir, 'rsync-transient-done'), { force: true });
  try {
    await writeFile(path.join(dataDir, 'rsync-invocations.txt'), '');
    await apiRequest(`${baseUrl}/api/smb`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        server: 'files.example.local', share: 'backups', username: 'backup-user',
        password: '', domain: 'WORKGROUP', mountPoint,
      }),
    });
    const settingsResponse = await apiRequest(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        compression: false, deleteExtra: false, verbose: false, inPlace: false, deleteDelay: false,
        excludeLargeFiles: false, maxFileSizeMB: 50, excludePatterns: ['.*'], bandwidthLimit: 0,
        retries: 2, notifyEmail: '', notifyOnError: true, notifyOnSuccess: false,
        logRetention: 30, parallelJobs: 1,
      }),
    });
    assert.equal(settingsResponse.status, 200);
    const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Rsync retry check', sourcePath, enabled: false, schedule: { type: 'manual' },
      }),
    });
    const job = await jobResponse.json();
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);

    let state;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'success') break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'success');
    assert.equal((await readFile(path.join(dataDir, 'rsync-invocations.txt'), 'utf8')).trim().split('\n').length, 3);
    const retryLog = state.logs.find(log => log.level === 'warning' && log.jobName === job.name);
    assert.match(retryLog.message, /Попытка rsync: 1\/2/);
    assert.match(retryLog.message, /Источник: .*rsync-retry-source/);
    assert.match(retryLog.message, /Назначение: .*Rsync retry check/);
    assert.match(retryLog.message, /Команда: rsync \[/);
    assert.match(retryLog.message, /Connection reset by peer/);
  } finally {
    await rm(path.join(dataDir, 'rsync-transient'), { force: true });
    await rm(path.join(dataDir, 'rsync-transient-done'), { force: true });
  }
});

test('backup preserves rsync stderr diagnostics when verbose stdout is large', async () => {
  const sourcePath = path.join(dataDir, 'diagnostic-source');
  const mountPoint = path.join(dataDir, 'diagnostic-mount');
  await mkdir(sourcePath);
  await writeFile(path.join(dataDir, 'rsync-error'), '');
  await writeFile(path.join(dataDir, 'rsync-invocations.txt'), '');

  const smbResponse = await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local',
      share: 'backups',
      username: 'backup-user',
      password: '',
      domain: 'WORKGROUP',
      mountPoint,
    }),
  });
  assert.equal(smbResponse.status, 200);

  const settingsResponse = await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      compression: false,
      deleteExtra: false,
      verbose: true,
      inPlace: true,
      excludePatterns: ['custom-backup-ignore-*'],
      bandwidthLimit: 0,
      retries: 3,
      notifyEmail: '',
      notifyOnError: true,
      notifyOnSuccess: false,
      logRetention: 30,
      parallelJobs: 1,
    }),
  });
  assert.equal(settingsResponse.status, 200);

  const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Rsync diagnostic check',
      sourcePath,
      enabled: false,
      schedule: { type: 'manual' },
    }),
  });
  assert.equal(jobResponse.status, 201);
  const job = await jobResponse.json();

  const runResponse = await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' });
  assert.equal(runResponse.status, 202);

  let state;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const stateResponse = await apiRequest(`${baseUrl}/api/state`);
    state = await stateResponse.json();
    const lastStatus = state.jobs.find(item => item.id === job.id)?.lastStatus;
    if (lastStatus === 'success' || lastStatus === 'error') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'error');
  const rsyncArgs = (await readFile(path.join(dataDir, 'rsync-args.txt'), 'utf8')).trim().split('\n');
  assert.ok(rsyncArgs.includes('--inplace'));
  assert.ok(rsyncArgs.includes('--exclude=custom-backup-ignore-*'));
  assert.ok(!rsyncArgs.includes('--exclude=.*'));
  const errorLog = state.logs.find(log => log.level === 'error' && log.jobName === job.name);
  assert.match(errorLog.message, /Попытка rsync: 1\/3/);
  assert.match(errorLog.message, /завершился с кодом 23/);
  assert.match(errorLog.message, /частичная передача из-за ошибки/);
  assert.match(errorLog.message, /Проблемный путь: \/mock\/destination\/папка с ошибкой/);
  assert.match(errorLog.message, /Источник: .*diagnostic-source/);
  assert.match(errorLog.message, /Назначение: .*Rsync diagnostic check/);
  assert.match(errorLog.message, /Команда: rsync \[/);
  assert.match(errorLog.message, /Invalid argument \(22\)/);
  assert.match(errorLog.message, /stderr-start-marker/);
  assert.match(errorLog.message, /stderr-end-marker/);
  assert.ok(errorLog.message.length > 100_000);
  assert.equal((await readFile(path.join(dataDir, 'rsync-invocations.txt'), 'utf8')).trim().split('\n').length, 1);
  assert.deepEqual(
    (await readFile(path.join(dataDir, 'rsync-locale.txt'), 'utf8')).trim().split('\n'),
    ['C.UTF-8', 'C.UTF-8'],
  );
  const commandArgs = JSON.parse(errorLog.message.match(/Команда: rsync (\[[^\n]+\])/)[1]);
  assert.ok(commandArgs.includes(`${sourcePath}${path.sep}`));
  assert.ok(commandArgs.includes(`${path.join(mountPoint, os.hostname(), job.name)}${path.sep}`));
});

test('SMTP test and backup errors send email without exposing the SMTP password', async t => {
  const initialSettings = (await (await apiRequest(`${baseUrl}/api/state`)).json()).settings;
  if (!initialSettings.smtpAvailable) {
    t.skip(initialSettings.smtpUnavailableReason);
    return;
  }

  const smtp = startMockSmtp();
  await new Promise(resolve => smtp.server.listen(0, '127.0.0.1', resolve));
  const address = smtp.server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a mock SMTP port.');
  const updateSettings = {
    ...initialSettings,
    notifyEmail: 'admin@example.org',
    notifyLevel: 'all',
    smtpEnabled: true,
    smtpHost: '127.0.0.1',
    smtpPort: address.port,
    smtpSecure: false,
    smtpUsername: 'admin@example.org',
    smtpPassword: 'smtp-test-secret',
  };
  await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updateSettings),
  });
  assert.equal(smtp.messageCount, 0, 'Informational settings logs must not trigger event notifications.');
  await writeFile(path.join(dataDir, 'rsync-error'), '');
  const sourcePath = path.join(dataDir, 'smtp-notification-source');
  const mountPoint = path.join(dataDir, 'smtp-notification-mount');
  await mkdir(sourcePath);
  try {
    const publicSettings = (await (await apiRequest(`${baseUrl}/api/state`)).json()).settings;
    assert.equal(publicSettings.smtpPassword, '');
    assert.equal(publicSettings.smtpPasswordConfigured, true);
    assert.equal((await apiRequest(`${baseUrl}/api/settings/test-email`, { method: 'POST' })).status, 200);

    await apiRequest(`${baseUrl}/api/smb`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        server: 'files.example.local', share: 'backups', username: 'backup-user',
        password: '', domain: 'WORKGROUP', mountPoint,
      }),
    });
    const configuredSettings = (await (await apiRequest(`${baseUrl}/api/state`)).json()).settings;
    await apiRequest(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...configuredSettings, notifyLevel: 'warnings_errors' }),
    });
    assert.equal(smtp.messageCount, 1, 'Settings updates must not trigger notifications at any level.');
    const jobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SMTP error notice', sourcePath, enabled: false, schedule: { type: 'manual' },
      }),
    });
    const job = await jobResponse.json();
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${job.id}/run`, { method: 'POST' })).status, 202);

    let state;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      if (state.jobs.find(item => item.id === job.id)?.lastStatus === 'error' && smtp.messageCount >= 2) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(state.jobs.find(item => item.id === job.id)?.lastStatus, 'error');
    assert.ok(smtp.messageCount >= 2, 'The failed backup should trigger an email notification.');
    const errorNotification = decodeSmtpMessage(smtp.messages.at(-1));
    assert.ok(errorNotification.includes(`Имя машины: ${os.hostname()}`));
    assert.match(errorNotification, /Дата и время выполнения: \d{2}\.\d{2}\.\d{4}, \d{2}:\d{2}:\d{2}/);
    assert.ok(errorNotification.includes(`Задание: ${job.name}`));
    assert.ok(errorNotification.includes(`Состав: ${sourcePath}`));
    assert.ok(errorNotification.includes('Тип задания: Синхронизация'));
    assert.ok(errorNotification.includes('Статус из журнала: Ошибка (error)'));
    assert.ok(errorNotification.includes('Ошибка синхронизации:'));

    await rm(path.join(dataDir, 'rsync-error'), { force: true });
    const savedSettings = (await (await apiRequest(`${baseUrl}/api/state`)).json()).settings;
    await apiRequest(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...savedSettings, notifyLevel: 'all' }),
    });
    const successJobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SMTP success notice', sourcePath, enabled: false, schedule: { type: 'manual' },
      }),
    });
    const successJob = await successJobResponse.json();
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${successJob.id}/run`, { method: 'POST' })).status, 202);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      if (state.jobs.find(item => item.id === successJob.id)?.lastStatus === 'success' && smtp.messageCount >= 3) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(state.jobs.find(item => item.id === successJob.id)?.lastStatus, 'success');
    assert.ok(smtp.messageCount >= 3, 'The all-results policy should notify on successful backups.');

    const warningSettings = (await (await apiRequest(`${baseUrl}/api/state`)).json()).settings;
    await apiRequest(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...warningSettings, notifyLevel: 'warnings_errors', deleteExtra: true }),
    });
    const warningJobName = 'SMTP warning notice';
    const warningDestination = path.join(mountPoint, os.hostname(), warningJobName);
    const warningSource = path.join(dataDir, 'smtp-warning-source');
    await mkdir(warningSource);
    await mkdir(warningDestination, { recursive: true });
    await Promise.all(['old-file.txt', 'keep-a.txt', 'keep-b.txt', 'keep-c.txt'].map(name =>
      writeFile(path.join(warningDestination, name), 'destination file'),
    ));
    const warningJobResponse = await apiRequest(`${baseUrl}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: warningJobName, sourcePath: warningSource, enabled: false, schedule: { type: 'manual' },
      }),
    });
    const warningJob = await warningJobResponse.json();
    assert.equal((await apiRequest(`${baseUrl}/api/jobs/${warningJob.id}/run`, { method: 'POST' })).status, 202);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      state = await (await apiRequest(`${baseUrl}/api/state`)).json();
      if (state.jobs.find(item => item.id === warningJob.id)?.lastStatus === 'awaitingConfirmation' && smtp.messageCount >= 4) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(state.jobs.find(item => item.id === warningJob.id)?.lastStatus, 'awaitingConfirmation');
    assert.ok(smtp.messageCount >= 4, 'A warning whose text is not a fixed success/error phrase should trigger an email.');
    const warningNotification = decodeSmtpMessage(smtp.messages.at(-1));
    assert.ok(warningNotification.includes(`Задание: ${warningJob.name}`));
    assert.ok(warningNotification.includes(`Состав: ${warningSource}`));
    assert.ok(warningNotification.includes('Тип задания: Синхронизация'));
    assert.ok(warningNotification.includes('Статус из журнала: Предупреждение (warning)'));
    assert.ok(warningNotification.includes('ожидает подтверждения массового удаления'));

    const recoveryDirectory = path.join(mountPoint, os.hostname(), 'SMTP-recovery');
    await mkdir(recoveryDirectory, { recursive: true });
    await writeFile(path.join(recoveryDirectory, 'backup.tar.gz'), 'invalid test archive');
    await writeFile(path.join(dataDir, 'tar-restore-error'), '');
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    const restoreErrorsBefore = state.logs.filter(log => log.message.startsWith('Ошибка тестового восстановления:')).length;
    const failedRestoreResponse = await apiRequest(`${baseUrl}/api/recovery/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'SMTP-recovery/backup.tar.gz' }),
    });
    assert.equal(failedRestoreResponse.status, 500);
    for (let attempt = 0; attempt < 50 && smtp.messageCount < 4; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(smtp.messageCount >= 4, 'A failed test restore should trigger an email notification.');
    state = await (await apiRequest(`${baseUrl}/api/state`)).json();
    assert.equal(
      state.logs.filter(log => log.message.startsWith('Ошибка тестового восстановления:')).length,
      restoreErrorsBefore + 1,
      'A failed test restore should be logged once.',
    );
  } finally {
    await rm(path.join(dataDir, 'rsync-error'), { force: true });
    await rm(path.join(dataDir, 'tar-restore-error'), { force: true });
    await new Promise(resolve => smtp.server.close(resolve));
    const currentSettings = (await (await apiRequest(`${baseUrl}/api/state`)).json()).settings;
    await apiRequest(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...currentSettings,
        notifyEmail: '',
        smtpHost: '',
        smtpUsername: '',
        smtpPassword: '',
      }),
    });
  }
});

test('settings export excludes passwords and import replaces configuration safely', async () => {
  const state = (await (await apiRequest(`${baseUrl}/api/state`)).json());
  const smbResponse = await apiRequest(`${baseUrl}/api/smb`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      server: 'files.example.local', share: 'backups', username: 'backup-user',
      password: 'smb-export-secret', domain: 'WORKGROUP', mountPoint: '/mnt/backup-import',
    }),
  });
  assert.equal(smbResponse.status, 200);
  await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...state.settings,
      notifyEmail: 'admin@example.org',
      smtpHost: 'smtp.example.org',
      smtpUsername: 'admin@example.org',
      smtpPassword: 'smtp-export-secret',
    }),
  });
  const exportResponse = await apiRequest(`${baseUrl}/api/settings/export`);
  assert.equal(exportResponse.status, 200);
  const exported = await exportResponse.json();
  const exportText = JSON.stringify(exported);
  assert.equal(exported.format, 'backup-manager-settings');
  assert.ok(!exportText.includes('smb-export-secret'));
  assert.ok(!exportText.includes('smtp-export-secret'));
  assert.ok(!('lastStatus' in (exported.jobs[0] || {})));
  exported.jobs = [{
    name: 'Imported history',
    sourcePath: '/home/imported-data',
    enabled: false,
    schedule: { type: 'manual' },
    mode: 'history',
    historyRetention: 4,
    historyRetentionDays: 90,
  }];
  const invalidImport = await apiRequest(`${baseUrl}/api/settings/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...exported, version: 99 }),
  });
  assert.equal(invalidImport.status, 400);

  const importResponse = await apiRequest(`${baseUrl}/api/settings/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(exported),
  });
  assert.equal(importResponse.status, 200);
  assert.equal((await importResponse.json()).jobsImported, 1);
  const importedState = await (await apiRequest(`${baseUrl}/api/state`)).json();
  assert.equal(importedState.jobs.length, 1);
  assert.equal(importedState.jobs[0].name, 'Imported history');
  assert.equal(importedState.jobs[0].lastStatus, 'never');
  assert.equal(importedState.jobs[0].historyRetentionDays, 90);
  assert.equal(importedState.smbConfig.passwordConfigured, false);
  assert.equal(importedState.settings.smtpPasswordConfigured, false);
  const persisted = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'));
  assert.equal(persisted.smbConfig.password, '');
  assert.equal(persisted.settings.smtpPassword, '');
});

test('logs can be cleared by a date period or all at once', async () => {
  const getLogs = async () => (await (await apiRequest(`${baseUrl}/api/state`)).json()).logs;
  const initialState = await (await apiRequest(`${baseUrl}/api/state`)).json();
  await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(initialState.settings),
  });
  const initialLogs = await getLogs();
  assert.ok(initialLogs.length > 0);

  const futureStart = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const futureEnd = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
  const noMatchResponse = await apiRequest(`${baseUrl}/api/logs`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: futureStart, to: futureEnd }),
  });
  assert.equal(noMatchResponse.status, 200);
  assert.equal((await noMatchResponse.json()).deletedCount, 0);
  assert.equal((await getLogs()).length, initialLogs.length);

  const invalidPeriodResponse = await apiRequest(`${baseUrl}/api/logs`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: futureEnd, to: futureStart }),
  });
  assert.equal(invalidPeriodResponse.status, 400);
  assert.equal((await getLogs()).length, initialLogs.length);

  const periodResponse = await apiRequest(`${baseUrl}/api/logs`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: '1970-01-01T00:00:00.000Z',
      to: '9999-12-31T23:59:59.999Z',
    }),
  });
  assert.equal(periodResponse.status, 200);
  assert.equal((await periodResponse.json()).deletedCount, initialLogs.length);
  assert.equal((await getLogs()).length, 0);

  const state = await (await apiRequest(`${baseUrl}/api/state`)).json();
  await apiRequest(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state.settings),
  });
  assert.equal((await getLogs()).length, 1);
  const clearAllResponse = await apiRequest(`${baseUrl}/api/logs`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(clearAllResponse.status, 200);
  assert.equal((await clearAllResponse.json()).deletedCount, 1);
  assert.equal((await getLogs()).length, 0);

  const persisted = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'));
  assert.deepEqual(persisted.logs, []);
});
