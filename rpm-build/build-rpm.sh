#!/bin/bash
#
# Backup Manager RPM build script
#
# Использование:
#   ./build-rpm.sh
#
# Требования:
#   - Node.js 22+
#   - npm
#   - rpm-build
#
# Результат:
#   RPM пакет в ~/rpmbuild/RPMS/noarch/
#

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
PKG_NAME="backup-manager"

# ==========================================
# [1/7] Проверка зависимостей для сборки
# ==========================================
echo "[1/7] Проверка зависимостей..."
for cmd in node npm rpmbuild; do
    if ! command -v "$cmd" &>/dev/null; then
        echo "ОШИБКА: Не найдена команда: $cmd"
        case "$cmd" in
            node|npm)
                echo "Установите: sudo dnf install nodejs npm"
                ;;
            rpmbuild)
                echo "Установите: sudo dnf install rpm-build"
                ;;
        esac
        exit 1
    fi
done

cd "$PROJECT_DIR"
PKG_VERSION="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).version")"
PKG_RELEASE="$(node -p "JSON.parse(require('node:fs').readFileSync('package.json', 'utf8')).packageRelease")"
echo "=========================================="
echo " Сборка RPM пакета: $PKG_NAME"
echo " Версия: $PKG_VERSION-$PKG_RELEASE"
echo "=========================================="
echo ""

echo "✓ Все зависимости для сборки найдены"
echo ""

# ==========================================
# [2/7] Установка npm зависимостей
# ==========================================
echo "[2/7] Установка npm зависимостей..."
npm ci
npm ci --omit=dev --prefix "$PROJECT_DIR/server"
echo "✓ npm зависимости установлены"
echo ""

# ==========================================
# [3/7] Сборка веб-приложения
# ==========================================
echo "[3/7] Сборка веб-приложения..."
VITE_APP_VERSION="$PKG_VERSION-$PKG_RELEASE" npm run build
echo "✓ Веб-приложение собрано"
echo ""

# ==========================================
# [4/7] Подготовка структуры rpmbuild
# ==========================================
echo "[4/7] Подготовка структуры rpmbuild..."

# Создание директорий rpmbuild
mkdir -p ~/rpmbuild/{BUILD,RPMS,SOURCES,SPECS,SRPMS}

# Формирование spec с версией приложения и выпуском пакета
sed -e "s/@APP_VERSION@/$PKG_VERSION/g" \
    -e "s/@PKG_RELEASE@/$PKG_RELEASE/g" \
    "$SCRIPT_DIR/SPECS/$PKG_NAME.spec.in" > "$HOME/rpmbuild/SPECS/$PKG_NAME.spec"

# Копирование исходных файлов (скрипты, конфиги)
cp "$SCRIPT_DIR/SOURCES/backup.sh" ~/rpmbuild/SOURCES/
cp "$SCRIPT_DIR/SOURCES/backup-all.sh" ~/rpmbuild/SOURCES/
cp "$SCRIPT_DIR/SOURCES/mount-smb.sh" ~/rpmbuild/SOURCES/
cp "$SCRIPT_DIR/SOURCES/setup.sh" ~/rpmbuild/SOURCES/
cp "$SCRIPT_DIR/SOURCES/uninstall.sh" ~/rpmbuild/SOURCES/
cp "$SCRIPT_DIR/SOURCES/backup.conf" ~/rpmbuild/SOURCES/
cp "$SCRIPT_DIR/SOURCES/backup-manager.conf" ~/rpmbuild/SOURCES/
cp "$SCRIPT_DIR/SOURCES/backup-manager.desktop" ~/rpmbuild/SOURCES/
cp "$SCRIPT_DIR/SOURCES/backup-manager-api.service" ~/rpmbuild/SOURCES/
cp "$PROJECT_DIR/scripts/install-minisign.sh" ~/rpmbuild/SOURCES/
cp "$PROJECT_DIR/LICENSE" ~/rpmbuild/SOURCES/
rm -rf ~/rpmbuild/SOURCES/manual
cp -r "$PROJECT_DIR/manual" ~/rpmbuild/SOURCES/manual

# Копирование собранного веб-приложения
rm -rf ~/rpmbuild/SOURCES/dist
mkdir -p ~/rpmbuild/SOURCES/dist
cp -r "$PROJECT_DIR/dist/"* ~/rpmbuild/SOURCES/dist/
rm -rf ~/rpmbuild/SOURCES/server
mkdir -p ~/rpmbuild/SOURCES/server
cp "$PROJECT_DIR/server/index.js" ~/rpmbuild/SOURCES/server/
cp "$PROJECT_DIR/server/updater.js" ~/rpmbuild/SOURCES/server/
cp "$PROJECT_DIR/server/smtp.js" ~/rpmbuild/SOURCES/server/
cp "$PROJECT_DIR/server/usb-format.js" ~/rpmbuild/SOURCES/server/
cp "$PROJECT_DIR/server/webhook.js" ~/rpmbuild/SOURCES/server/
if [ -f "$PROJECT_DIR/server/update-public-key.minisig" ]; then
    cp "$PROJECT_DIR/server/update-public-key.minisig" ~/rpmbuild/SOURCES/server/
fi
cp "$PROJECT_DIR/server/install-package-update.sh" ~/rpmbuild/SOURCES/server/
cp "$PROJECT_DIR/server/package.json" ~/rpmbuild/SOURCES/server/
cp "$PROJECT_DIR/server/package-lock.json" ~/rpmbuild/SOURCES/server/
cp -r "$PROJECT_DIR/server/node_modules" ~/rpmbuild/SOURCES/server/

cp "$PROJECT_DIR/assets/backup-manager.svg" ~/rpmbuild/SOURCES/teanrus-backup-manager.svg
cp "$PROJECT_DIR/assets/backup-manager.png" ~/rpmbuild/SOURCES/teanrus-backup-manager.png
echo "  ✓ Иконка найдена и скопирована"

echo "✓ Структура rpmbuild подготовлена"
echo ""

# ==========================================
# [5/7] Проверка spec файла
# ==========================================
echo "[5/7] Проверка spec файла..."
cd ~/rpmbuild

# Проверка что все файлы на месте
MISSING=0
for f in backup.sh backup-all.sh mount-smb.sh setup.sh backup.conf backup-manager.conf backup-manager.desktop backup-manager-api.service teanrus-backup-manager.svg teanrus-backup-manager.png LICENSE; do
    if [ ! -f "SOURCES/$f" ]; then
        echo "  ⚠ Отсутствует: SOURCES/$f"
        MISSING=$((MISSING + 1))
    fi
done

if [ ! -f "SOURCES/server/index.js" ]; then
    echo "  ⚠ Отсутствует: SOURCES/server/index.js"
    MISSING=$((MISSING + 1))
fi
if [ ! -f "SOURCES/server/webhook.js" ]; then
    echo "  ⚠ Отсутствует: SOURCES/server/webhook.js"
    MISSING=$((MISSING + 1))
fi

if [ ! -d "SOURCES/dist" ] || [ -z "$(ls -A SOURCES/dist 2>/dev/null)" ]; then
    echo "  ⚠ Отсутствует: SOURCES/dist/"
    MISSING=$((MISSING + 1))
fi

if [ $MISSING -gt 0 ]; then
    echo "ОШИБКА: Не найдено $MISSING файлов"
    exit 1
fi

echo "✓ Все файлы на месте"
echo ""

# ==========================================
# [6/7] Сборка RPM
# ==========================================
echo "[6/7] Сборка RPM пакета..."
rpmbuild -ba SPECS/$PKG_NAME.spec
echo "✓ RPM пакет собран"
echo ""

# ==========================================
# [7/7] Результат
# ==========================================
echo "[7/7] Результат сборки..."
echo ""
echo "=========================================="
echo " ✓ RPM пакет успешно собран!"
echo "=========================================="
echo ""
echo " Файл пакета:"

RPM_FILE=$(ls ~/rpmbuild/RPMS/noarch/$PKG_NAME-$PKG_VERSION-$PKG_RELEASE.*.rpm 2>/dev/null | head -1)
if [ -n "$RPM_FILE" ]; then
    ls -lh "$RPM_FILE"
    echo ""
    echo " Размер: $(du -h "$RPM_FILE" | cut -f1)"
    echo ""
    echo " Установка:"
    echo "   sudo dnf install $RPM_FILE"
else
    ls -lh ~/rpmbuild/RPMS/noarch/ 2>/dev/null || echo "  (проверьте ~/rpmbuild/RPMS/noarch/)"
fi

echo ""
echo " После установки:"
echo "   sudo /usr/share/backup-manager/scripts/setup.sh"
echo ""
echo " Веб-интерфейс: http://localhost:8080"
echo " Ярлык в меню:  Приложения → Системные → Резервное копирование"
echo ""
echo "=========================================="
