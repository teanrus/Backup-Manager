#!/bin/bash
set -euo pipefail

if [ "$EUID" -ne 0 ]; then
    echo "Ошибка: запустите скрипт от имени root (sudo $0)." >&2
    exit 1
fi

if [ "${1:-}" = "--rotate-token" ] || [ "${1:-}" = "-r" ]; then
    if [ ! -d /etc/backup-manager ]; then
        echo "Ошибка: приложение не настроено. Сначала выполните setup.sh." >&2
        exit 1
    fi
    umask 077
    API_TOKEN="$(openssl rand -hex 32)"
    token_tmp="$(mktemp /etc/backup-manager/api-token.XXXXXX)"
    htpasswd_tmp="$(mktemp /etc/backup-manager/htpasswd.XXXXXX)"
    printf '%s\n' "$API_TOKEN" > "$token_tmp"
    API_TOKEN_HASH="$(printf '%s\n' "$API_TOKEN" | openssl passwd -6 -stdin)"
    printf 'backup:%s\n' "$API_TOKEN_HASH" > "$htpasswd_tmp"
    chown root:root "$token_tmp"
    chown root:nginx "$htpasswd_tmp"
    chmod 600 "$token_tmp"
    chmod 640 "$htpasswd_tmp"
    mv -f "$htpasswd_tmp" /etc/backup-manager/htpasswd
    mv -f "$token_tmp" /etc/backup-manager/api-token
    systemctl restart backup-manager-api.service nginx.service
    echo "Пароль веб-интерфейса обновлён:"
    echo "  $API_TOKEN"
    exit 0
fi

mkdir -p /var/lib/backup-manager
chmod 700 /var/lib/backup-manager
install -d -o root -g nginx -m 750 /etc/backup-manager
umask 077
API_TOKEN="$(openssl rand -hex 32)"
printf '%s\n' "$API_TOKEN" > /etc/backup-manager/api-token
API_TOKEN_HASH="$(printf '%s\n' "$API_TOKEN" | openssl passwd -6 -stdin)"
printf 'backup:%s\n' "$API_TOKEN_HASH" > /etc/backup-manager/htpasswd
chown root:nginx /etc/backup-manager/htpasswd
chmod 600 /etc/backup-manager/api-token
chmod 640 /etc/backup-manager/htpasswd
systemctl disable --now redos-backup-manager.timer >/dev/null 2>&1 || true
systemctl disable --now redos-backup-manager.service >/dev/null 2>&1 || true
rm -f /etc/cron.d/redos-backup-manager
systemctl enable nginx.service
systemctl enable backup-manager-api.service
systemctl restart backup-manager-api.service
systemctl restart nginx.service
echo "Готово. Откройте http://localhost:8080 и войдите:"
echo "  Имя пользователя: backup"
echo "  Пароль: $API_TOKEN"
