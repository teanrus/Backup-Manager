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
    getent group www-data >/dev/null || {
        echo "Ошибка: не найдена группа www-data." >&2
        exit 1
    }
    umask 077
    api_token="$(openssl rand -hex 32)"
    token_tmp="$(mktemp /etc/backup-manager/api-token.XXXXXX)"
    htpasswd_tmp="$(mktemp /etc/backup-manager/htpasswd.XXXXXX)"
    printf '%s\n' "$api_token" > "$token_tmp"
    api_token_hash="$(printf '%s\n' "$api_token" | openssl passwd -6 -stdin)"
    printf 'backup:%s\n' "$api_token_hash" > "$htpasswd_tmp"
    chown root:root "$token_tmp"
    chown root:www-data "$htpasswd_tmp"
    chmod 600 "$token_tmp"
    chmod 640 "$htpasswd_tmp"
    mv -f "$htpasswd_tmp" /etc/backup-manager/htpasswd
    mv -f "$token_tmp" /etc/backup-manager/api-token
    systemctl restart backup-manager-api.service nginx.service
    echo "Пароль веб-интерфейса обновлён:"
    echo "  $api_token"
    exit 0
fi

if ! getent group www-data >/dev/null; then
    echo "Ошибка: не найдена группа www-data, необходимая для доступа Nginx к файлу авторизации." >&2
    exit 1
fi

install -d -o root -g www-data -m 750 /etc/backup-manager
install -d -o root -g root -m 755 /var/log/backup-manager
install -d -o root -g root -m 700 /var/lib/backup-manager

umask 077
api_token="$(openssl rand -hex 32)"
printf '%s\n' "$api_token" > /etc/backup-manager/api-token
api_token_hash="$(printf '%s\n' "$api_token" | openssl passwd -6 -stdin)"
printf 'backup:%s\n' "$api_token_hash" > /etc/backup-manager/htpasswd
chown root:www-data /etc/backup-manager/htpasswd
chmod 600 /etc/backup-manager/api-token
chmod 640 /etc/backup-manager/htpasswd

nginx -t
systemctl enable nginx.service
systemctl enable backup-manager-api.service
systemctl restart backup-manager-api.service
systemctl restart nginx.service

echo "Готово. Откройте http://localhost:8080 и войдите:"
echo "  Имя пользователя: backup"
echo "  Пароль: $api_token"
