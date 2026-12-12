#!/bin/sh

# Пример локального hook-скрипта для Backup Manager.
# Backend передаёт JSON уведомления через stdin.
# Редактировать только параметры между комментариями ниже.

LOG_FILE="${BACKUP_MANAGER_HOOK_LOG:-/var/log/backup-manager-notifications.jsonl}"
PAYLOAD="$(cat)"

mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || exit 1

# Каждое уведомление записывается одной JSON-строкой.
printf '%s\n' "$PAYLOAD" >> "$LOG_FILE" || exit 1

# Дополнительные переменные окружения доступны скрипту:
# BACKUP_MANAGER_LEVEL
# BACKUP_MANAGER_JOB_NAME
# BACKUP_MANAGER_HOSTNAME

# Коды возврата не равные 0 считаются ошибкой доставки hook-уведомления.
exit 0
