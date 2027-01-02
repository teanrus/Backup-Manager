import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = 'teanrus/Backup-Manager';
const releaseTag = 'dist';
const releaseApiUrl = `https://api.github.com/repos/${repository}/releases/tags/${releaseTag}`;
const releaseAssetsUrl = `https://github.com/${repository}/releases/expanded_assets/${releaseTag}`;
const releasePageUrl = `https://github.com/${repository}/releases/tag/${releaseTag}`;
const maxPackageBytes = 250 * 1024 * 1024;
const checksumManifestName = 'SHA256SUMS';
const checksumSignatureName = 'SHA256SUMS.minisig';
const serverDirectory = path.dirname(fileURLToPath(import.meta.url));
const embeddedUpdatePublicKeyPath = path.join(serverDirectory, 'update-public-key.minisig');
const bundledMinisignPath = path.join(serverDirectory, 'minisign');

function runQuery(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error?.code === 'ENOENT') return null;
  if (result.error) throw new Error(`Не удалось выполнить ${command}: ${result.error.message}`);
  return result.status === 0 ? result.stdout.trim() : null;
}

function commandAvailable(command) {
  return spawnSync('/bin/sh', ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', command]).status === 0;
}

function parsePackageVersion(value) {
  const match = value.match(/^(?<application>\d+(?:\.\d+)+)-(?<release>\d+)(?:\.[A-Za-z0-9._-]+)?$/);
  if (!match) throw new Error(`Неизвестный формат версии пакета: ${value}`);
  return {
    application: match.groups.application.split('.').map(Number),
    release: Number(match.groups.release),
  };
}

export function comparePackageVersions(left, right) {
  const leftVersion = parsePackageVersion(left);
  const rightVersion = parsePackageVersion(right);
  const segmentCount = Math.max(leftVersion.application.length, rightVersion.application.length);
  for (let index = 0; index < segmentCount; index += 1) {
    const difference = (leftVersion.application[index] || 0) - (rightVersion.application[index] || 0);
    if (difference) return Math.sign(difference);
  }
  return Math.sign(leftVersion.release - rightVersion.release);
}

function parseAssetVersion(name, format) {
  const pattern = format === 'deb'
    ? /^backup-manager_(\d+(?:\.\d+)+)-(\d+)_all\.deb$/
    : /^backup-manager-(\d+(?:\.\d+)+)-(\d+)(?:\.[A-Za-z0-9._-]+)?\.noarch\.rpm$/;
  const match = name.match(pattern);
  return match ? `${match[1]}-${match[2]}` : null;
}

export function parseDebMetadata(output) {
  const fields = Object.fromEntries(
    output.split(/\r?\n/)
      .map(line => line.match(/^([A-Za-z0-9-]+):\s*(.*)$/))
      .filter(Boolean)
      .map(([, name, value]) => [name.toLowerCase(), value]),
  );
  return {
    name: fields.package,
    version: fields.version,
    architecture: fields.architecture,
  };
}

export function selectReleaseAsset(release, format) {
  if (!release || release.tag_name !== releaseTag || release.draft || !Array.isArray(release.assets)) {
    throw new Error(`Не удалось получить опубликованный GitHub Release с тегом ${releaseTag}.`);
  }
  const candidates = release.assets
    .filter(asset => typeof asset.name === 'string')
    .map(asset => ({ name: asset.name, version: parseAssetVersion(asset.name, format) }))
    .filter(asset => asset.version)
    .sort((left, right) => comparePackageVersions(right.version, left.version));
  if (!candidates.length) {
    throw new Error(`В Release ${releaseTag} не найден пакет формата ${format.toUpperCase()}.`);
  }
  if (!release.assets.some(asset => asset.name === checksumManifestName)) {
    throw new Error(`В Release ${releaseTag} не найден файл контрольных сумм ${checksumManifestName}.`);
  }
  return candidates[0];
}

export function parseReleaseAssetsPage(html) {
  const assetLinkPattern = /<a\b[^>]*\bhref=["'](?:https:\/\/github\.com)?\/teanrus\/Backup-Manager\/releases\/download\/dist\/([^"'?#]+)["'][^>]*>/gi;
  const assets = [...html.matchAll(assetLinkPattern)]
    .map(([, name]) => ({ name: decodeURIComponent(name) }));
  return { tag_name: releaseTag, draft: false, assets };
}

export async function fetchReleaseMetadata(request = fetch) {
  const response = await request(releaseApiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Backup-Manager',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 403) {
    if (!response.ok) {
      throw new Error(`GitHub вернул HTTP ${response.status} при проверке Release ${releaseTag}.`);
    }
    return response.json();
  }

  const fallbackResponse = await request(releaseAssetsUrl, {
    headers: {
      Accept: 'text/html',
      'User-Agent': 'Backup-Manager',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!fallbackResponse.ok) {
    throw new Error(`GitHub API вернул HTTP 403 при проверке Release ${releaseTag}; резервный список файлов вернул HTTP ${fallbackResponse.status}.`);
  }
  return parseReleaseAssetsPage(await fallbackResponse.text());
}

export function getInstalledPackage() {
  const debVersion = runQuery('dpkg-query', ['-W', '-f=${Version}', 'backup-manager']);
  if (debVersion) {
    const installer = commandAvailable('apt-get') ? 'apt-get' : null;
    return {
      format: 'deb',
      currentVersion: debVersion,
      installer,
      canInstall: process.getuid?.() === 0 && Boolean(installer) && commandAvailable('systemd-run'),
    };
  }

  const rpmMetadata = runQuery('rpm', ['-q', '--qf', '%{VERSION}-%{RELEASE}\n%{ARCH}', 'backup-manager']);
  if (rpmMetadata) {
    const [currentVersion, architecture] = rpmMetadata.split(/\r?\n/);
    if (architecture !== 'noarch') throw new Error(`Архитектура установленного RPM не поддерживается: ${architecture}`);
    const installer = ['dnf', 'yum'].find(commandAvailable) || null;
    return {
      format: 'rpm',
      currentVersion,
      installer,
      canInstall: process.getuid?.() === 0 && Boolean(installer) && commandAvailable('systemd-run'),
    };
  }

  const error = new Error('Не удалось определить установленный DEB- или RPM-пакет Backup Manager.');
  error.status = 501;
  throw error;
}

export async function checkForUpdate() {
  const installed = getInstalledPackage();
  const release = await fetchReleaseMetadata();
  const asset = selectReleaseAsset(release, installed.format);
  const latestVersion = asset.version;
  const updateAvailable = comparePackageVersions(latestVersion, installed.currentVersion) > 0;
  const canInstall = installed.canInstall;
  const installUnavailableReason = canInstall
    ? ''
    : process.getuid?.() !== 0
      ? 'Для установки требуется системная служба с правами root.'
      : !installed.installer
        ? 'Не найден поддерживаемый пакетный менеджер для этого формата.'
        : 'Не найден systemd-run для безопасного выполнения обновления после перезапуска службы.';

  return {
    currentVersion: installed.currentVersion,
    latestVersion,
    updateAvailable,
    format: installed.format,
    canInstall,
    installUnavailableReason,
    releaseUrl: releasePageUrl,
    assetName: asset.name,
    installer: installed.installer,
  };
}

async function readLimitedBody(
  response,
  maxBytes = maxPackageBytes,
  limitMessage = 'Размер пакета превышает допустимый предел 250 МБ.',
  missingMessage = 'GitHub не вернул содержимое пакета.',
) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error(missingMessage);
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error(limitMessage);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, totalBytes);
}

export function verifyPackageChecksum(packageBytes, manifest, assetName) {
  const entries = manifest.split(/\r?\n/)
    .map(line => line.match(/^([a-f\d]{64}) [ *](.+)$/i))
    .filter(match => match?.[2] === assetName);
  if (entries.length !== 1) {
    throw new Error(`В ${checksumManifestName} должна быть ровно одна контрольная сумма для ${assetName}.`);
  }
  const actualChecksum = createHash('sha256').update(packageBytes).digest('hex');
  if (actualChecksum !== entries[0][1].toLowerCase()) {
    throw new Error(`Контрольная сумма SHA-256 пакета ${assetName} не совпадает.`);
  }
}

export async function verifyChecksumManifestSignature(
  packageDirectory,
  checksumManifest,
  { minisignPath = bundledMinisignPath } = {},
) {
  const signatureUrl = `https://github.com/${repository}/releases/download/${releaseTag}/${checksumSignatureName}`;
  const signatureResponse = await fetch(signatureUrl, {
    headers: { 'User-Agent': 'Backup-Manager' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!signatureResponse.ok) {
    throw new Error(`Не удалось скачать подпись контрольных сумм из GitHub (HTTP ${signatureResponse.status}).`);
  }

  const signatureBytes = await readLimitedBody(
    signatureResponse,
    64 * 1024,
    'Размер подписи контрольных сумм превышает допустимый предел 64 КБ.',
    'GitHub не вернул подпись контрольных сумм.',
  );
  if (!signatureBytes.toString('utf8').startsWith('untrusted comment:')) {
    throw new Error(`Файл ${checksumSignatureName} имеет некорректный формат.`);
  }

  let publicKey = process.env.BACKUP_MANAGER_UPDATE_PUBLIC_KEY;
  if (!publicKey) {
    try {
      publicKey = await readFile(embeddedUpdatePublicKeyPath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!publicKey?.trim()) {
    throw new Error(`Найдено ${checksumSignatureName}, но встроенный публичный ключ обновлений отсутствует.`);
  }

  const manifestPath = path.join(packageDirectory, checksumManifestName);
  const signaturePath = path.join(packageDirectory, checksumSignatureName);
  const publicKeyPath = path.join(packageDirectory, 'update-public-key.minisig');
  await writeFile(manifestPath, checksumManifest, { mode: 0o600, flag: 'wx' });
  await writeFile(signaturePath, signatureBytes, { mode: 0o600, flag: 'wx' });
  await writeFile(publicKeyPath, publicKey, { mode: 0o600, flag: 'wx' });
  const minisignArgs = ['-Vm', manifestPath, '-x', signaturePath, '-p', publicKeyPath];
  let result = spawnSync(minisignPath, minisignArgs, {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error?.code === 'ENOENT' && minisignPath !== 'minisign') {
    result = spawnSync('minisign', minisignArgs, {
      encoding: 'utf8',
      timeout: 10_000,
    });
  }
  if (result.error?.code === 'ENOENT') throw new Error('Для проверки подписи обновления требуется утилита minisign.');
  if (result.error) throw new Error(`Не удалось проверить подпись обновления: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`Подпись файла контрольных сумм не прошла проверку: ${result.stderr.trim() || 'недопустимая подпись'}`);
  }
}

function verifyPackage(packagePath, format, expectedVersion) {
  const result = format === 'deb'
    ? spawnSync('dpkg-deb', ['--field', packagePath, 'Package', 'Version', 'Architecture'], { encoding: 'utf8', timeout: 20_000 })
    : spawnSync('rpm', ['-qp', '--qf', '%{NAME}\n%{VERSION}-%{RELEASE}\n%{ARCH}\n', packagePath], { encoding: 'utf8', timeout: 20_000 });
  if (result.error || result.status !== 0) {
    throw new Error(`Не удалось проверить метаданные загруженного пакета: ${result.error?.message || result.stderr.trim()}`);
  }
  let metadata;
  if (format === 'deb') {
    metadata = parseDebMetadata(result.stdout);
  } else {
    const [name, version, architecture] = result.stdout.trim().split(/\r?\n/);
    metadata = { name, version, architecture };
  }
  const expectedArchitecture = format === 'deb' ? 'all' : 'noarch';
  if (metadata.name !== 'backup-manager' || metadata.architecture !== expectedArchitecture ||
      !metadata.version || comparePackageVersions(metadata.version, expectedVersion) !== 0) {
    throw new Error('Метаданные загруженного пакета не совпадают с ожидаемыми.');
  }
}

export async function readUpdateStatus(dataDir) {
  try {
    return JSON.parse(await readFile(path.join(dataDir, 'update-status.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return { status: 'idle' };
    throw new Error(`Не удалось прочитать состояние обновления: ${error.message}`);
  }
}

async function writeUpdateStatus(dataDir, status) {
  const statusPath = path.join(dataDir, 'update-status.json');
  const temporaryPath = `${statusPath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(status)}\n`, { mode: 0o600 });
  await rename(temporaryPath, statusPath);
}

export async function preparePackageUpdate(update, dataDir, updaterScriptPath) {
  const packageDirectory = await mkdtemp(path.join(dataDir, 'package-update-'));
  const packagePath = path.join(packageDirectory, update.assetName);
  const downloadUrl = `https://github.com/${repository}/releases/download/${releaseTag}/${encodeURIComponent(update.assetName)}`;
  let prepared = false;
  try {
    const checksumUrl = `https://github.com/${repository}/releases/download/${releaseTag}/${checksumManifestName}`;
    const checksumResponse = await fetch(checksumUrl, {
      headers: { 'User-Agent': 'Backup-Manager' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!checksumResponse.ok) {
      throw new Error(`Не удалось скачать файл контрольных сумм из GitHub (HTTP ${checksumResponse.status}).`);
    }
    const checksumBytes = await readLimitedBody(
      checksumResponse,
      64 * 1024,
      'Размер файла контрольных сумм превышает допустимый предел 64 КБ.',
      'GitHub не вернул файл контрольных сумм.',
    );
    const checksumManifest = checksumBytes.toString('utf8');
    await verifyChecksumManifestSignature(packageDirectory, checksumManifest);

    const response = await fetch(downloadUrl, {
      headers: { 'User-Agent': 'Backup-Manager' },
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`Не удалось скачать пакет из GitHub (HTTP ${response.status}).`);
    const packageBytes = await readLimitedBody(response);
    verifyPackageChecksum(packageBytes, checksumManifest, update.assetName);
    await writeFile(packagePath, packageBytes, { mode: 0o600, flag: 'wx' });
    verifyPackage(packagePath, update.format, update.latestVersion);

    const unitName = `backup-manager-update-${randomUUID()}`;
    const status = {
      status: 'installing',
      targetVersion: update.latestVersion,
      unitName,
      startedAt: new Date().toISOString(),
    };
    await writeUpdateStatus(dataDir, status);
    let launchPromise;
    const preparedUpdate = {
      status,
      start: () => {
        if (launchPromise) return launchPromise;
        launchPromise = (async () => {
          let details;
          try {
            const result = spawnSync('systemd-run', [
              `--unit=${unitName}`,
              '--collect',
              '--no-block',
              '--property=Type=oneshot',
              '--description=Backup Manager package update',
              '/bin/sh',
              updaterScriptPath,
              update.installer,
              packagePath,
              path.join(dataDir, 'update-status.json'),
              update.latestVersion,
              unitName,
              packageDirectory,
            ], { encoding: 'utf8', timeout: 15_000 });
            if (!result.error && result.status === 0) return;
            details = result.error?.message || result.stderr.trim() || `код ${result.status}`;
          } catch (error) {
            details = error.message;
          }
          const failedStatus = {
            ...status,
            status: 'failed',
            error: `Не удалось запустить службу обновления: ${details}`,
          };
          try {
            await writeUpdateStatus(dataDir, failedStatus);
          } finally {
            await rm(packageDirectory, { recursive: true, force: true });
          }
        })();
        return launchPromise;
      },
    };
    prepared = true;
    return preparedUpdate;
  } finally {
    if (!prepared) await rm(packageDirectory, { recursive: true, force: true });
  }
}
