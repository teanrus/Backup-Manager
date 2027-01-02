import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const retainedVersionCount = 5;

function packageVersionFromAsset(assetName) {
  const packageName = assetName.endsWith('.sha256')
    ? assetName.slice(0, -'.sha256'.length)
    : assetName;
  const match = packageName.match(
    /^backup-manager_(\d+(?:\.\d+)+)-(\d+)_all\.deb$|^backup-manager-(\d+(?:\.\d+)+)-(\d+)\.noarch\.rpm$/,
  );
  if (!match) return null;
  return match[1]
    ? `${match[1]}-${match[2]}`
    : `${match[3]}-${match[4]}`;
}

function compareVersions(left, right) {
  const parts = version => version.split(/[.-]/).map(Number);
  const leftParts = parts(left);
  const rightParts = parts(right);

  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function getReleaseAssetsToPrune(existingAssets, currentAssets) {
  const versions = new Set(
    [...existingAssets, ...currentAssets]
      .filter(assetName => !assetName.endsWith('.sha256'))
      .map(packageVersionFromAsset)
      .filter(Boolean),
  );
  const retainedVersions = new Set(
    [...versions]
      .sort(compareVersions)
      .slice(-retainedVersionCount),
  );

  return existingAssets.filter(assetName => {
    const version = packageVersionFromAsset(assetName);
    return version !== null && !retainedVersions.has(version);
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [existingAssetsPath, currentAssetsDirectory] = process.argv.slice(2);
  if (!existingAssetsPath || !currentAssetsDirectory) {
    console.error('Usage: node prune-release-assets.js <existing-assets-file> <current-assets-directory>');
    process.exit(2);
  }

  const existingAssets = readFileSync(existingAssetsPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean);
  const currentAssets = readdirSync(currentAssetsDirectory);
  const assetsToPrune = getReleaseAssetsToPrune(existingAssets, currentAssets);
  process.stdout.write(assetsToPrune.join('\n'));
  if (assetsToPrune.length > 0) process.stdout.write('\n');
}
