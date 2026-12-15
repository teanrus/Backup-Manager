# Пример локального hook-уведомления

Файл [`notify.sh`](./notify.sh) является примером локального hook-скрипта для Backup Manager.
Он принимает JSON из стандартного ввода и записывает каждое уведомление одной строкой в журнал.

## Установка

Сначала создайте каталог назначения и установите скрипт. Ниже показан вариант для пакета,
установленного из текущего репозитория или исходной копии проекта:

```sh
cd /путь/к/Backup-Manager/manual
sudo install -d -o root -g root -m 0750 /opt/backup-manager
sudo install -o root -g root -m 0750 notify.sh /opt/backup-manager/notify.sh
```

Если каталог уже открыт в другом месте, используйте полный путь к файлу:

```sh
sudo install -d -o root -g root -m 0750 /opt/backup-manager
sudo install -o root -g root -m 0750 \
  /полный/путь/к/Backup-Manager/manual/notify.sh \
  /opt/backup-manager/notify.sh
```

Проверить создание файлов можно командами:

```sh
ls -l /opt/backup-manager/notify.sh
test -x /opt/backup-manager/notify.sh && echo "Скрипт установлен и исполняемый"
```

Если файл из каталога документации недоступен на системе, создайте его самостоятельно.
Например, скопируйте содержимое [`notify.sh`](./notify.sh) в редакторе или выполните:

```sh
sudo install -d -o root -g root -m 0750 /opt/backup-manager
sudo tee /opt/backup-manager/notify.sh >/dev/null <<'SCRIPT'
#!/bin/sh
PAYLOAD="$(cat)"
LOG_FILE="${BACKUP_MANAGER_HOOK_LOG:-/var/log/backup-manager-notifications.jsonl}"
mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || exit 1
printf "%s\n" "$PAYLOAD" >> "$LOG_FILE" || exit 1
exit 0
SCRIPT
sudo chown root:root /opt/backup-manager/notify.sh
sudo chmod 0750 /opt/backup-manager/notify.sh
```

В настройках Backup Manager включите **«Локальный hook»** и укажите абсолютный путь:

```text
/opt/backup-manager/notify.sh
```

По умолчанию уведомления записываются в:

```text
/var/log/backup-manager-notifications.jsonl
```

Другой файл журнала можно указать переменной окружения:

```sh
BACKUP_MANAGER_HOOK_LOG=/var/log/backup-manager/events.jsonl
```

Переменную нельзя задать через интерфейс: она должна быть доступна службе backend или системному запуску скрипта.

## Передаваемые данные

Backup Manager передаёт скрипту JSON через стандартный ввод:

```json
{
  "source": "backup-manager",
  "hostname": "pc-name",
  "timestamp": "2026-12-12T17:28:03.157Z",
  "level": "success",
  "status": "success",
  "message": "Текст записи журнала",
  "jobName": "Название задания",
  "subject": "Тема уведомления",
  "text": "Дата и время выполнения: 12.12.2026, 17:28:03\nПодробности уведомления"
}
```

Поле `timestamp` содержит дату и время события в формате ISO 8601 (UTC), а в `text`
это же время указано в удобном для чтения формате локального часового пояса сервера.

В дополнение скрипту доступны переменные:

- `BACKUP_MANAGER_LEVEL` — `success`, `warning` или `error`;
- `BACKUP_MANAGER_JOB_NAME` — имя задания или пустая строка;
- `BACKUP_MANAGER_HOSTNAME` — имя машины.

## Проверка

Сохраните настройки hook и нажмите **«Сохранить и выполнить тест»**.

Для ручной проверки передайте тестовый JSON через стандартный ввод:

```sh
printf '%s\n' '{"level":"success","message":"Тестовое уведомление"}' |
  BACKUP_MANAGER_LEVEL=success BACKUP_MANAGER_JOB_NAME= \
  BACKUP_MANAGER_HOSTNAME="$(hostname)" /opt/backup-manager/notify.sh
```

Проверьте журнал:

```sh
tail -n 20 /var/log/backup-manager-notifications.jsonl
```

## Безопасность и диагностика

- Скрипт должен иметь право на чтение и выполнение для пользователя службы Backup Manager.
- Каталог и файл журнала не должны быть доступны для записи обычным пользователям.
- Скрипт завершается кодом `0` при успешной обработке.
- Любой другой код завершения считаются ошибкой доставки и записывается в журнал Backup Manager.
- Не запускайте скрипт от имени root по умолчанию; выдавайте только минимально необходимые права.
- Перед использованием в производственной сети замените запись в журнал на интеграцию с Zabbix, Mattermost, systemd-journal или другой локальной системой.
