# Пример локального hook-уведомления

Файл [`notify.sh`](./notify.sh) является примером локального hook-скрипта для Backup Manager.
Он принимает JSON из стандартного ввода и записывает каждое уведомление одной строкой в журнал.

## Установка

Скопируйте скрипт в отдельный защищённый каталог:

```sh
sudo install -o root -g root -m 0750 notify.sh /opt/backup-manager/notify.sh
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
  "text": "Подробности уведомления"
}
```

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
