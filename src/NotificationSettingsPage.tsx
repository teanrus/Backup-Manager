import React, { useEffect, useState } from 'react';
import { api, BackupSettings } from './api';

interface NotificationSettingsPageProps {
  settings: BackupSettings;
  onSave: (settings: BackupSettings) => Promise<boolean>;
}

export const NotificationSettingsPage: React.FC<NotificationSettingsPageProps> = ({ settings: savedSettings, onSave }) => {
  const [settings, setSettings] = useState(savedSettings);
  const smtpAvailable = savedSettings.smtpAvailable !== false;
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [testingEmail, setTestingEmail] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [testingHook, setTestingHook] = useState(false);
  const [successMessage, setSuccessMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  useEffect(() => {
    if (!dirty) setSettings(savedSettings);
  }, [savedSettings, dirty]);

  const update = (changes: Partial<BackupSettings>) => {
    setSettings(current => ({ ...current, ...changes }));
    setDirty(true);
    setSaved(false);
    setSuccessMessage('');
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

  const testChannel = async (
    setTesting: (testing: boolean) => void,
    test: () => Promise<unknown>,
    successText: string,
    fallbackError: string,
  ) => {
    setTesting(true);
    setSuccessMessage('');
    setErrorMessage('');
    try {
      if (!await onSave(settings)) return;
      setDirty(false);
      setSaved(true);
      await test();
      setSuccessMessage(successText);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : fallbackError);
    } finally {
      setTesting(false);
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
        <h2 className="text-2xl font-bold text-slate-800">Уведомления</h2>
        <p className="text-slate-500 text-sm mt-1">Выберите, о каких событиях сообщать и через какие каналы их доставлять</p>
      </div>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-4 flex items-center gap-2">
          <i className="fa-solid fa-filter text-blue-600" aria-hidden="true"></i>
          Уровень уведомлений
        </h3>
        <label htmlFor="notification-level" className="block text-sm font-medium text-slate-700 mb-1.5">
          Отправлять во все включённые каналы
        </label>
        <select
          id="notification-level"
          value={settings.notifyLevel}
          onChange={event => update({ notifyLevel: event.target.value as BackupSettings['notifyLevel'] })}
          className="w-full max-w-xl px-3 py-2.5 border border-slate-300 rounded-lg text-sm"
        >
          <option value="all">Все результаты</option>
          <option value="warnings_errors">Предупреждения и ошибки</option>
          <option value="errors_only">Только ошибки</option>
        </select>
        <p className="text-xs text-slate-500 mt-2">
          Уровень применяется ко всем включённым каналам независимо от их типа.
        </p>
      </section>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-4 flex items-center gap-2">
          <i className="fa-solid fa-envelope text-blue-600" aria-hidden="true"></i>
          Email-уведомления
        </h3>
        {toggle(
          'Включить SMTP',
          settings.smtpEnabled,
          () => update({ smtpEnabled: !settings.smtpEnabled }),
          'Отправлять письма с результатами резервного копирования.',
          !smtpAvailable,
        )}
        {!smtpAvailable && (
          <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3 mt-4" role="status">
            {savedSettings.smtpUnavailableReason || 'SMTP-уведомления недоступны на этой системе. Остальные функции приложения работают.'}
          </p>
        )}
        <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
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
          Пароль SMTP хранится только на сервере приложения и не возвращается интерфейсу или в экспортный файл.
        </p>
        <button
          type="button"
          onClick={() => void testChannel(setTestingEmail, api.testEmail, 'Тестовое письмо отправлено.', 'Не удалось отправить тестовое письмо.')}
          disabled={!smtpAvailable || !settings.smtpEnabled || testingEmail || saving}
          className="mt-4 px-4 py-2 bg-slate-100 text-slate-700 text-sm rounded-lg hover:bg-slate-200 disabled:opacity-50"
        >
          {testingEmail ? 'Отправка…' : 'Сохранить и отправить тест'}
        </button>
      </section>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-4 flex items-center gap-2">
          <i className="fa-solid fa-arrow-right-arrow-left text-blue-600" aria-hidden="true"></i>
          Webhook-уведомления
        </h3>
        {toggle('Включить Webhook', settings.webhookEnabled, () => update({ webhookEnabled: !settings.webhookEnabled }), 'Отправлять JSON POST-запросы в систему мониторинга или шлюз.')}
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
        {toggle(
          'Разрешить Webhook в частной сети',
          settings.webhookAllowPrivateNetwork,
          () => update({ webhookAllowPrivateNetwork: !settings.webhookAllowPrivateNetwork }),
          'Включайте только для доверенного адреса. Loopback, link-local и зарезервированные адреса остаются запрещены.',
          !settings.webhookEnabled,
        )}
        <p className="text-xs text-slate-500 mt-3">
          Запрос содержит JSON с полями level, message, jobName, hostname и text. Секрет передаётся в заголовке X-Backup-Manager-Secret.
        </p>
        <button
          type="button"
          onClick={() => void testChannel(setTestingWebhook, api.testWebhook, 'Тестовый запрос Webhook отправлен.', 'Не удалось проверить Webhook.')}
          disabled={!settings.webhookEnabled || testingWebhook || saving}
          className="mt-4 px-4 py-2 bg-slate-100 text-slate-700 text-sm rounded-lg hover:bg-slate-200 disabled:opacity-50"
        >
          {testingWebhook ? 'Отправка…' : 'Сохранить и отправить тест'}
        </button>
      </section>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-6">
        <h3 className="font-semibold text-slate-800 mb-4 flex items-center gap-2">
          <i className="fa-solid fa-terminal text-blue-600" aria-hidden="true"></i>
          Локальный hook-скрипт
        </h3>
        {toggle('Включить локальный hook', settings.hookEnabled, () => update({ hookEnabled: !settings.hookEnabled }), 'Передавать уведомление исполняемому локальному скрипту.')}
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
          onClick={() => void testChannel(setTestingHook, api.testHook, 'Локальный hook-скрипт выполнен.', 'Не удалось выполнить hook-скрипт.')}
          disabled={!settings.hookEnabled || testingHook || saving}
          className="mt-4 px-4 py-2 bg-slate-100 text-slate-700 text-sm rounded-lg hover:bg-slate-200 disabled:opacity-50"
        >
          {testingHook ? 'Выполнение…' : 'Сохранить и выполнить тест'}
        </button>
      </section>

      {errorMessage && <div role="alert" className="text-sm text-red-700">{errorMessage}</div>}
      {successMessage && <div role="status" className="text-sm text-green-700">{successMessage}</div>}
      <div className="flex items-center gap-3">
        <button
          onClick={() => void handleSave()}
          disabled={saving || testingEmail || testingWebhook || testingHook || !dirty}
          className="px-5 py-2.5 bg-blue-600 text-white text-sm rounded-lg hover:bg-blue-700 transition-colors flex items-center gap-2 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <i className="fa-solid fa-floppy-disk" aria-hidden="true"></i>
          {saving ? 'Сохранение…' : 'Сохранить уведомления'}
        </button>
        {saved && <span className="text-sm text-green-600 flex items-center gap-1"><i className="fa-solid fa-circle-check" aria-hidden="true"></i> Сохранено</span>}
      </div>
    </div>
  );
};
