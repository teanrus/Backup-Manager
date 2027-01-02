#!/bin/sh
set -eu

MINISIGN_VERSION=2.0.1
MINISIGN_SHA256=a6e6f0eb5affcd13b730fcd04acc0537c9260ef03eee0b510af2c35255c4273d
MINISIGN_URL="https://github.com/jedisct1/minisign/releases/download/${MINISIGN_VERSION}/minisign-${MINISIGN_VERSION}-linux.tar.gz"
MINISIGN_DIR=/usr/share/backup-manager/server
MINISIGN_PATH="$MINISIGN_DIR/minisign"

if [ -x "$MINISIGN_PATH" ]; then
    INSTALLED_VERSION="$("$MINISIGN_PATH" -v 2>/dev/null || true)"
    if [ "$INSTALLED_VERSION" = "minisign $MINISIGN_VERSION" ]; then
        exit 0
    fi
fi

if [ ! -e "$MINISIGN_PATH" ] && command -v minisign >/dev/null 2>&1; then
    echo "Используется установленная системная утилита minisign."
    exit 0
fi

case "$(uname -m)" in
    x86_64|amd64) ARCH=x86_64 ;;
    aarch64|arm64) ARCH=aarch64 ;;
    *)
        echo "Ошибка: для архитектуры $(uname -m) нет встроенной сборки minisign." >&2
        exit 1
        ;;
esac

for command in curl sha256sum tar install; do
    if ! command -v "$command" >/dev/null 2>&1; then
        echo "Ошибка: для установки minisign не найдена команда $command." >&2
        exit 1
    fi
done

TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT
ARCHIVE="$TEMP_DIR/minisign.tar.gz"
MINISIGN_BINARY="$TEMP_DIR/minisign-linux/$ARCH/minisign"

curl --fail --location --silent --show-error \
    --retry 3 --connect-timeout 10 --max-time 120 \
    --proto '=https' --tlsv1.2 \
    --output "$ARCHIVE" "$MINISIGN_URL"
if ! printf '%s  %s\n' "$MINISIGN_SHA256" "$ARCHIVE" | sha256sum --check --status; then
    echo "Ошибка: контрольная сумма загруженного архива minisign не совпадает." >&2
    exit 1
fi

tar -xzf "$ARCHIVE" --directory "$TEMP_DIR" --no-same-owner --no-same-permissions \
    "minisign-linux/$ARCH/minisign"
"$MINISIGN_BINARY" -v >/dev/null

install -d -m 755 "$MINISIGN_DIR"
install -m 755 "$MINISIGN_BINARY" "$MINISIGN_PATH.tmp"
mv -f "$MINISIGN_PATH.tmp" "$MINISIGN_PATH"
echo "Установлен minisign $MINISIGN_VERSION ($ARCH)."
