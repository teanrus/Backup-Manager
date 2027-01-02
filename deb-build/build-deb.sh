#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
PACKAGE_NAME="backup-manager"
BUILD_DIR="$(mktemp -d)"
PACKAGE_ROOT="$BUILD_DIR/package"

cleanup() {
    rm -rf "$BUILD_DIR"
}
trap cleanup EXIT

for command in node npm dpkg-deb; do
    if ! command -v "$command" >/dev/null 2>&1; then
        echo "Ошибка: не найдена команда $command. Сборку выполняйте на Debian/Ubuntu с установленным dpkg." >&2
        exit 1
    fi
done

cd "$PROJECT_DIR"
APP_VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"
PACKAGE_RELEASE="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).packageRelease")"
VERSION="${APP_VERSION}-${PACKAGE_RELEASE}"
OUTPUT_DIR="$PROJECT_DIR/dist/packages"
OUTPUT_FILE="$OUTPUT_DIR/${PACKAGE_NAME}_${VERSION}_all.deb"

npm ci
npm ci --omit=dev --prefix "$PROJECT_DIR/server"
VITE_APP_VERSION="$VERSION" npm run build

mkdir -p \
    "$PACKAGE_ROOT/DEBIAN" \
    "$PACKAGE_ROOT/usr/share/backup-manager/web" \
    "$PACKAGE_ROOT/usr/share/backup-manager/server" \
    "$PACKAGE_ROOT/usr/share/backup-manager/scripts" \
    "$PACKAGE_ROOT/usr/share/applications" \
    "$PACKAGE_ROOT/usr/share/icons/hicolor/scalable/apps" \
    "$PACKAGE_ROOT/usr/share/icons/hicolor/256x256/apps" \
    "$PACKAGE_ROOT/usr/share/doc/$PACKAGE_NAME" \
    "$PACKAGE_ROOT/etc/nginx/conf.d" \
    "$PACKAGE_ROOT/usr/lib/systemd/system" \
    "$PACKAGE_ROOT/etc/logrotate.d" \
    "$PACKAGE_ROOT/var/lib/backup-manager" \
    "$PACKAGE_ROOT/var/log/backup-manager"

cp -a "$PROJECT_DIR/dist/." "$PACKAGE_ROOT/usr/share/backup-manager/web/"
install -m 644 "$PROJECT_DIR/server/index.js" "$PACKAGE_ROOT/usr/share/backup-manager/server/index.js"
install -m 644 "$PROJECT_DIR/server/updater.js" "$PACKAGE_ROOT/usr/share/backup-manager/server/updater.js"
install -m 644 "$PROJECT_DIR/server/smtp.js" "$PACKAGE_ROOT/usr/share/backup-manager/server/smtp.js"
install -m 644 "$PROJECT_DIR/server/usb-format.js" "$PACKAGE_ROOT/usr/share/backup-manager/server/usb-format.js"
install -m 644 "$PROJECT_DIR/server/webhook.js" "$PACKAGE_ROOT/usr/share/backup-manager/server/webhook.js"
if [ -f "$PROJECT_DIR/server/update-public-key.minisig" ]; then
    install -m 644 "$PROJECT_DIR/server/update-public-key.minisig" "$PACKAGE_ROOT/usr/share/backup-manager/server/update-public-key.minisig"
fi
install -m 644 "$PROJECT_DIR/server/install-package-update.sh" "$PACKAGE_ROOT/usr/share/backup-manager/server/install-package-update.sh"
install -m 644 "$PROJECT_DIR/server/package.json" "$PACKAGE_ROOT/usr/share/backup-manager/server/package.json"
install -m 644 "$PROJECT_DIR/server/package-lock.json" "$PACKAGE_ROOT/usr/share/backup-manager/server/package-lock.json"
cp -a "$PROJECT_DIR/server/node_modules" "$PACKAGE_ROOT/usr/share/backup-manager/server/node_modules"
install -m 755 "$PROJECT_DIR/scripts/install-minisign.sh" "$PACKAGE_ROOT/usr/share/backup-manager/scripts/install-minisign.sh"
install -m 644 "$SCRIPT_DIR/../rpm-build/SOURCES/backup-manager.desktop" "$PACKAGE_ROOT/usr/share/applications/backup-manager.desktop"
install -m 644 "$PROJECT_DIR/assets/backup-manager.svg" "$PACKAGE_ROOT/usr/share/icons/hicolor/scalable/apps/teanrus-backup-manager.svg"
install -m 644 "$PROJECT_DIR/assets/backup-manager.png" "$PACKAGE_ROOT/usr/share/icons/hicolor/256x256/apps/teanrus-backup-manager.png"
install -m 644 "$PROJECT_DIR/LICENSE" "$PACKAGE_ROOT/usr/share/doc/$PACKAGE_NAME/copyright"
install -m 755 "$SCRIPT_DIR/setup.sh" "$PACKAGE_ROOT/usr/share/backup-manager/scripts/setup.sh"
install -m 644 "$SCRIPT_DIR/backup-manager-api.service" "$PACKAGE_ROOT/usr/lib/systemd/system/backup-manager-api.service"
install -m 644 "$SCRIPT_DIR/backup-manager.conf" "$PACKAGE_ROOT/etc/nginx/conf.d/backup-manager.conf"
install -m 644 "$SCRIPT_DIR/DEBIAN/conffiles" "$PACKAGE_ROOT/DEBIAN/conffiles"
install -m 755 "$SCRIPT_DIR/DEBIAN/postinst" "$PACKAGE_ROOT/DEBIAN/postinst"
install -m 755 "$SCRIPT_DIR/DEBIAN/prerm" "$PACKAGE_ROOT/DEBIAN/prerm"
install -m 755 "$SCRIPT_DIR/DEBIAN/postrm" "$PACKAGE_ROOT/DEBIAN/postrm"
install -m 644 "$PROJECT_DIR/LICENSE" "$PACKAGE_ROOT/usr/share/doc/$PACKAGE_NAME/copyright"
mkdir -p "$PACKAGE_ROOT/usr/share/doc/$PACKAGE_NAME/manual"
cp -a "$PROJECT_DIR/manual/." "$PACKAGE_ROOT/usr/share/doc/$PACKAGE_NAME/manual/"
if [ -f "$SCRIPT_DIR/backup-manager.logrotate" ]; then
    install -m 644 "$SCRIPT_DIR/backup-manager.logrotate" "$PACKAGE_ROOT/etc/logrotate.d/backup-manager"
fi
sed "s/^Version: .*/Version: $VERSION/" "$SCRIPT_DIR/DEBIAN/control" > "$PACKAGE_ROOT/DEBIAN/control"

chmod 755 "$PACKAGE_ROOT/var/lib/backup-manager"
chmod 755 "$PACKAGE_ROOT/var/log/backup-manager"

mkdir -p "$OUTPUT_DIR"
dpkg-deb --build --root-owner-group "$PACKAGE_ROOT" "$OUTPUT_FILE"

echo "Debian пакет собран: $OUTPUT_FILE"
