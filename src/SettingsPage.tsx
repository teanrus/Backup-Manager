import React, { useEffect, useState } from 'react';
import { api, BackupSettings } from './api';

interface SettingsPageProps {
  settings: BackupSettings;
  backupMountPoint: string;
  onSave: (settings: BackupSettings) => Promise<boolean>;
  onImport: (settings: unknown) => Promise<boolean>;
}

export const SettingsPage: React.FC<SettingsPageProps> = ({ settings: savedSettings, backupMountPoint, onSave, onImport }) => {
  const [settings, setSettings] = useState(savedSettings);
  const smtpAvailable = savedSettings.smtpAvailable !== false;
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [testingHook, setTestingHook] = useState(false);
  const [emailMessage, setEmailMessage] = useState('');
  const [transferError, setTransferError] = useState('');

  useEffect(() => {
    if (!dirty) setSettings(savedSettings);
  }, [savedSettings, dirty]);

  const update = (changes: Partial<BackupSettings>) => {
    setSettings(current => ({ ...current, ...changes }));
    setDirty(true);
    setSaved(false);
  };

  const handleSave = async () => {
    setSaving(true);
    const success = await onSave(settings);
    setSaving(false);
    if (success) {
      setDirty(false);
      setSaved(true);
    }
  };

  const handleTestEmail = async () => {
    setTestingEmail(true);
    setEmailMessage('');
    setTransferError('');
    try {
      if (!await onSave(settings)) return;
      setDirty(false);
      setSaved(true);
      await api.testEmail();
      setEmailMessage('Тестовое письмо отправлено.');
    } catch (error) {
      setTransferError(error instanceof Error ? error.message : 'Не удалось отправить тестовое письмо.');
    } finally {
      setTestingEmail(false);
    }
  };

  const handleTestWebhook = async () => {
    setTestingWebhook(true);
    setEmailMessage('');
    setTransferError('');
    try {
      if (!await onSave(settings)) return;
      setDirty(false);
      setSaved(true);
      await api.testWebhook();
      setEmailMessage('Тестовый запрос Webhook отправлен.');
    } catch (error) {
      setTransferError(error instanceof Error ? error.message : 'Не удалось проверить Webhook.');
    } finally {
      setTestingWebhook(false);
    }
  };

  const handleTestHook = async () => {
    setTestingHook(true);
    setEmailMessage('');
    setTransferError('');
    try {
      if (!await onSave(settings)) return;
      setDirty(false);
      setSaved(true);
      await api.testHook();
      setEmailMessage('Локальный hook-скрипт выполнен.');
    } catch (error) {
      setTransferError(error instanceof Error ? error.message : 'Не удалось выполнить hook-скрипт.');
    } finally {
      setTestingHook(false);
    }
  };

  const handleExport = async () => {
    setTransferError('');
    try {
      const exported = await api.exportSettings();
      const url = URL.createObjectURL(new Blob([JSON.stringify(exported, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `backup-manager-settings-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      setTransferError(error instanceof Error ? error.message : 'Не удалось экспортировать настройки.');
    }
  };

  const handleImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setTransferError('');
    try {
      const imported = JSON.parse(await file.text());
      if (!window.confirm(
        'Импорт заменит общие настройки, конфигурацию SMB и список заданий. Пароли SMB и SMTP, а также секрет Webhook не включены в файл — их потребуется ввести повторно. Продолжить?',
      )) return;
      if (await onImport(imported)) setEmailMessage('Настройки и задания импортированы.');
    } catch (error) {
      setTransferError(error instanceof Error ? error.message : 'Не удалось импортировать настройки.');
    } finally {
      event.target.value = '';
    }
  };

  const toggle = (label: string, enabled: boolean, onClick: () => void, description?: string, disabled = false) => (
    <div className="flex items-center justify-between p-3 bg-slate-50 rounded-lg">
      <div>
        <p className="text-sm font-medium text-slate-700">{label}</p>
        {description && <p className="text-xs text-slate-500 mt-1">{description}</p>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={enabled}
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
        className={`w-12 h-6 rounded-full transition-colors ${enabled ? 'bg-blue-600' : 'bg-slate-300'} disabled:cursor-not-allowed disabled:opacity-50`}
      >
        <span className={`block w-5 h-5 bg-white rounded-full shadow transition-transform ${enabled ? 'translate-x-6' : 'translate-x-0.5'}`} />
      </button>
    </div>
  );

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-800">Настройки</h2>
        <p className="text-slate-500 text-sm mt-1">Параметры синхронизации, архивирования и журналирования</p>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-5 flex items-center gap-2">
          <i className="fa-solid fa-sliders text-blue-600"></i>
          Параметры rsync
        </h3>
        <div className="space-y-4">
          {toggle('Сжатие при передаче (-z)', settings.compression, () => update({ compression: !settings.compression }))}
          {toggle(
            'Удалять лишние файлы в копии (--delete)',
            settings.deleteExtra,
            () => {
              if (!settings.deleteExtra && !window.confirm(
                'Внимание: файлы в копии, отсутствующие в источнике, будут удаляться. При обнаружении удаления более 20% файлов задания будут приостановлены для подтверждения; задания по расписанию будут отменены.',
              )) return;
              update({ deleteExtra: !settings.deleteExtra, ...(settings.deleteExtra ? { deleteDelay: false } : {}) });
            },
            'Файлы в копии, отсутствующие в источнике, будут удалены. Если их больше 20% от копии, ручное задание потребует подтверждения, а запуск по расписанию будет отменён.',
          )}
          {toggle(
            'Отложить удаление (--delete-delay)',
            settings.deleteDelay,
            () => update({ deleteDelay: !settings.deleteDelay }),
            'Удаление включённых выше лишних файлов выполняется после передачи, а не в процессе синхронизации.',
            !settings.deleteExtra,
          )}
          {toggle('Подробный вывод (-v)', settings.verbose, () => update({ verbose: !settings.verbose }))}
          {toggle(
            'Записывать прямо в файл назначения (--inplace)',
            settings.inPlace,
            () => update({ inPlace: !settings.inPlace }),
            'rsync не создаёт временный файл с точкой в начале имени и не переименовывает его после передачи. Если копирование прервётся, файл в копии может остаться неполным или повреждённым.',
          )}
          {toggle(
            'Не передавать большие файлы',
            settings.excludeLargeFiles,
            () => update({ excludeLargeFiles: !settings.excludeLargeFiles }),
            'Файлы крупнее лимита не копируются. Уже существующие в резервной копии файлы сохраняются.',
          )}
          {settings.excludeLargeFiles && (
            <div className="max-w-sm">
              <label htmlFor="max-file-size-mb" className="block text-sm font-medium text-slate-700 mb-1.5">
                Максимальный размер файла (МБ, 1 МБ = 1 000 000 байт)
              </label>
              <input
                id="max-file-size-mb"
                type="number"
                min={1}
                max={1000000}
                step={1}
                value={settings.maxFileSizeMB}
                onChange={event => update({ maxFileSizeMB: Number(event.target.value) })}
                className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
              />
            </div>
          )}
          <div>
            <label htmlFor="rsync-exclude-patterns" className="block text-sm font-medium text-slate-700 mb-1.5">
              Маски исключения (по одной на строку)
            </label>
            <textarea
              id="rsync-exclude-patterns"
              rows={8}
              value={settings.excludePatterns.join('\n')}
              onChange={event => update({ excludePatterns: event.target.value.split(/\r?\n/).map(pattern => pattern.trim()) })}
              className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-blue-500 outline-none"
              aria-describedby="rsync-exclude-help"
            />
            <p id="rsync-exclude-help" className="text-xs text-slate-500 mt-1.5">
              Используются шаблоны rsync. Удалите стандартную строку, чтобы отключить соответствующее исключение, или добавьте свою маску. Ярлыки рабочего стола Linux `*.desktop`, временные файлы и файлы блокировок Р-7 Офис исключаются по умолчанию.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Ограничение скорости (Мбит/с, 0 — без ограничений)</label>
              <input
                type="number"
                min={0}
                max={1000000}
                step={1}
                value={settings.bandwidthLimit}
                onChange={event => update({ bandwidthLimit: Number(event.target.value) })}
                className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Попытки при ошибке (1–10)</label>
              <input
                type="number"
                min={1}
                max={10}
                step={1}
                value={settings.retries}
                onChange={event => update({ retries: Number(event.target.value) })}
                className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
              />
            </div>
          </div>
        </div>
      </div>

      <section className="bg-amber-50 rounded-xl border border-amber-200 shadow-sm p-6">
        <h3 className="font-semibold text-amber-900 mb-3 flex items-center gap-2">
          <i className="fa-solid fa-shield-virus text-amber-700" aria-hidden="true"></i>
          Исключение в политике Kaspersky Security Center
        </h3>
        <p className="text-sm text-amber-900">
          Чтобы проверить, влияет ли антивирус на создание архивов, добавьте точку монтирования резервной копии в исключения
          политики Kaspersky Endpoint Security for Linux, применяемой к этой машине:
        </p>
        <code className="block mt-3 px-3 py-2 rounded-lg bg-white border border-amber-200 text-sm font-mono text-slate-800 break-all">
          {backupMountPoint || 'Точка монтирования не настроена'}
        </code>
        <p className="text-xs text-amber-800 mt-3">
          Это только подсказка: Backup Manager не изменяет настройки Kaspersky или политику KSC. Исключение снижает антивирусную
          проверку указанного каталога; ограничьте его этой точкой монтирования и соблюдайте правила безопасности организации.
        </p>
      </section>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-4 flex items-center gap-2">
          <i className="fa-solid fa-database text-green-600"></i>
          Хранение журнала
        </h3>
        <label className="block text-sm font-medium text-slate-700 mb-1.5">Хранить записи (дней)</label>
        <input
          type="number"
          min={1}
          max={3650}
          value={settings.logRetention}
          onChange={event => update({ logRetention: Number(event.target.value) })}
          className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 outline-none"
        />
      </div>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-4 flex items-center gap-2">
          <i className="fa-solid fa-envelope text-blue-600"></i>
          Email-уведомления
        </h3>
        {toggle(
          'Включить SMTP',
          settings.smtpEnabled,
          () => update({ smtpEnabled: !settings.smtpEnabled }),
          'Отправлять письма с результатами резервного копирования.',
          !smtpAvailable,
        )}
        <div className="mt-4">
          <label htmlFor="notification-level" className="block text-sm font-medium text-slate-700 mb-1.5">Отправлять во включённые каналы</label>
          <select
            id="notification-level"
            value={settings.notifyLevel}
            onChange={event => update({ notifyLevel: event.target.value as BackupSettings['notifyLevel'] })}
            className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
          >
            <option value="all">Все результаты</option>
            <option value="warnings_errors">Предупреждения и ошибки</option>
            <option value="errors_only">Только ошибки</option>
          </select>
        </div>
        {!smtpAvailable && (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3 mb-4" role="status">
            {savedSettings.smtpUnavailableReason || 'SMTP-уведомления недоступны на этой системе. Остальные функции приложения работают.'}
          </p>
        )}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label htmlFor="notify-email" className="block text-sm font-medium text-slate-700 mb-1.5">Email администратора</label>
            <input
              id="notify-email"
              type="email"
              value={settings.notifyEmail}
              onChange={event => update({ notifyEmail: event.target.value })}
              disabled={!smtpAvailable || !settings.smtpEnabled}
              placeholder="admin@example.org"
              className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
            />
          </div>
          <div>
            <label htmlFor="smtp-host" className="block text-sm font-medium text-slate-700 mb-1.5">SMTP-сервер</label>
            <input
              id="smtp-host"
              type="text"
              value={settings.smtpHost}
              onChange={event => update({ smtpHost: event.target.value })}
              disabled={!smtpAvailable || !settings.smtpEnabled}
              placeholder="smtp.example.org"
              className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
            />
          </div>
          <div>
            <label htmlFor="smtp-port" className="block text-sm font-medium text-slate-700 mb-1.5">Порт SMTP</label>
            <input
              id="smtp-port"
              type="number"
              min={1}
              max={65535}
              value={settings.smtpPort}
              onChange={event => update({ smtpPort: Number(event.target.value) })}
              disabled={!smtpAvailable || !settings.smtpEnabled}
              className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
            />
          </div>
          <div>
            <label htmlFor="smtp-username" className="block text-sm font-medium text-slate-700 mb-1.5">Пользователь SMTP (необязательно)</label>
            <input
              id="smtp-username"
              type="text"
              value={settings.smtpUsername}
              onChange={event => update({ smtpUsername: event.target.value })}
              disabled={!smtpAvailable || !settings.smtpEnabled}
              autoComplete="username"
              className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
            />
          </div>
          <div>
            <label htmlFor="smtp-password" className="block text-sm font-medium text-slate-700 mb-1.5">Пароль SMTP</label>
            <input
              id="smtp-password"
              type="password"
              value={settings.smtpPassword}
              onChange={event => update({ smtpPassword: event.target.value })}
              disabled={!smtpAvailable || !settings.smtpEnabled}
              placeholder={settings.smtpPasswordConfigured ? 'Оставьте пустым, чтобы сохранить текущий' : 'Пароль SMTP'}
              autoComplete="new-password"
              className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
            />
          </div>
        </div>
        <label className="flex items-center gap-2 mt-4 text-sm text-slate-700">
          <input
            type="checkbox"
            checked={settings.smtpSecure}
            onChange={event => update({ smtpSecure: event.target.checked })}
            disabled={!smtpAvailable || !settings.smtpEnabled}
          />
          TLS при подключении (обычно порт 465; для 587 выключено)
        </label>
        <p className="text-xs text-slate-500 mt-3">
          Уведомления относятся к результатам резервных копий, проверок и восстановления. Для доставки нужны адрес получателя и SMTP-сервер. Пароль SMTP хранится только на сервере приложения и не возвращается интерфейсу или в экспортный файл.
        </p>
        <div className="flex flex-wrap items-center gap-3 mt-4">
          <button
            type="button"
            onClick={() => void handleTestEmail()}
            disabled={!smtpAvailable || !settings.smtpEnabled || testingEmail || saving}
            className="px-4 py-2 bg-slate-100 text-slate-700 text-sm rounded-lg hover:bg-slate-200 disabled:opacity-50"
          >
            {testingEmail ? 'Отправка…' : 'Сохранить и отправить тест'}
          </button>
          {emailMessage && <span role="status" className="text-sm text-green-700">{emailMessage}</span>}
        </div>
      </section>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-4 flex items-center gap-2">
          <i className="fa-solid fa-arrow-right-arrow-left text-blue-600"></i>
          Webhook-уведомления
        </h3>
        {toggle(
          'Включить Webhook',
          settings.webhookEnabled,
          () => update({ webhookEnabled: !settings.webhookEnabled }),
          'Отправлять JSON POST-запросы в систему мониторинга или шлюз.',
        )}
        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <label htmlFor="webhook-url" className="block text-sm font-medium text-slate-700 mb-1.5">URL Webhook</label>
            <input
              id="webhook-url"
              type="url"
              value={settings.webhookUrl}
              onChange={event => update({ webhookUrl: event.target.value })}
              disabled={!settings.webhookEnabled}
              placeholder="https://monitoring.example.org/backup-manager"
              className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
            />
          </div>
          <div>
            <label htmlFor="webhook-secret" className="block text-sm font-medium text-slate-700 mb-1.5">Секретный заголовок (необязательно)</label>
            <input
              id="webhook-secret"
              type="password"
              value={settings.webhookSecret}
              onChange={event => update({ webhookSecret: event.target.value })}
              disabled={!settings.webhookEnabled}
              placeholder={settings.webhookSecretConfigured ? 'Оставьте пустым, чтобы сохранить текущий' : 'Секрет для заголовка X-Backup-Manager-Secret'}
              autoComplete="new-password"
              className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
            />
          </div>
        </div>
        <p className="text-xs text-slate-500 mt-3">
          Запрос содержит JSON с полями level, message, jobName, hostname и text. Секрет передаётся в заголовке X-Backup-Manager-Secret.
        </p>
        <button
          type="button"
          onClick={() => void handleTestWebhook()}
          disabled={!settings.webhookEnabled || testingWebhook || saving}
          className="mt-4 px-4 py-2 bg-slate-100 text-slate-700 text-sm rounded-lg hover:bg-slate-200 disabled:opacity-50"
        >
          {testingWebhook ? 'Отправка…' : 'Сохранить и отправить тест'}
        </button>
      </section>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-4 flex items-center gap-2">
          <i className="fa-solid fa-terminal text-blue-600"></i>
          Локальный hook-скрипт
        </h3>
        {toggle(
          'Включить локальный hook',
          settings.hookEnabled,
          () => update({ hookEnabled: !settings.hookEnabled }),
          'Передавать уведомление исполняемому локальному скрипту.',
        )}
        <div className="mt-4">
          <label htmlFor="hook-script-path" className="block text-sm font-medium text-slate-700 mb-1.5">Абсолютный путь к скрипту</label>
          <input
            id="hook-script-path"
            type="text"
            value={settings.hookScriptPath}
            onChange={event => update({ hookScriptPath: event.target.value })}
            disabled={!settings.hookEnabled}
            placeholder="/opt/backup-manager/notify.sh"
            className="w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm font-mono"
          />
        </div>
        <p className="mt-2 text-xs text-slate-500">
          Укажите исполняемый файл hook-скрипта, например <span className="font-mono">/opt/backup-manager/notify.sh</span>. Путь к журналу вроде <span className="font-mono">/var/log/backup-manager-notifications.jsonl</span> не является скриптом.
        </p>
        <p className="text-xs text-slate-500 mt-3">
          JSON уведомления передаётся скрипту через стандартный ввод. Также доступны переменные BACKUP_MANAGER_LEVEL, BACKUP_MANAGER_JOB_NAME и BACKUP_MANAGER_HOSTNAME. Скрипт должен завершаться кодом 0.
        </p>
        <button
          type="button"
          onClick={() => void handleTestHook()}
          disabled={!settings.hookEnabled || testingHook || saving}
          className="mt-4 px-4 py-2 bg-slate-100 text-slate-700 text-sm rounded-lg hover:bg-slate-200 disabled:opacity-50"
        >
          {testingHook ? 'Выполнение…' : 'Сохранить и выполнить тест'}
        </button>
      </section>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-3 flex items-center gap-2">
          <i className="fa-solid fa-right-left text-blue-600"></i>
          Перенос конфигурации
        </h3>
        <p className="text-sm text-slate-500 mb-4">
          Файл содержит общие настройки, задания и параметры SMB, но не пароли. Импорт заменяет список заданий и параметры SMB; источники должны существовать на этом компьютере.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => void handleExport()} className="px-4 py-2 bg-blue-50 text-blue-700 text-sm rounded-lg hover:bg-blue-100">
            Экспортировать
          </button>
          <label className="px-4 py-2 bg-slate-100 text-slate-700 text-sm rounded-lg hover:bg-slate-200 cursor-pointer">
            Импортировать
            <input type="file" accept="application/json,.json" onChange={event => void handleImport(event)} className="sr-only" />
          </label>
          {transferError && <span role="alert" className="text-sm text-red-700">{transferError}</span>}
        </div>
      </section>

      <div className="flex items-center gap-3">
        <button
          onClick={() => void handleSave()}
          disabled={saving || testingEmail || !dirty}
          className="px-5 py-2.5 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 transition-colors flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <i className="fa-solid fa-floppy-disk"></i>
          {saving ? 'Сохранение…' : 'Сохранить настройки'}
        </button>
        {saved && <span className="text-sm text-green-600 flex items-center gap-1"><i className="fa-solid fa-circle-check"></i> Сохранено</span>}
      </div>
    </div>
  );
};
