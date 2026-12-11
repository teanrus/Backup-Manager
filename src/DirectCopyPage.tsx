import React, { useEffect, useState } from 'react';
import { api, DirectCopyStatus, LocalDirectory, UsbDevice } from './api';

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} МБ`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(1)} ГБ`;
  return `${(bytes / 1024 ** 4).toFixed(1)} ТБ`;
}

export const DirectCopyPage: React.FC = () => {
  const [mode, setMode] = useState<'ssh' | 'usb'>('ssh');
  const [sources, setSources] = useState<string[]>([]);
  const [sourceBytes, setSourceBytes] = useState(0);
  const [sourceFiles, setSourceFiles] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerPath, setPickerPath] = useState('/home');
  const [pickerDirectories, setPickerDirectories] = useState<LocalDirectory[]>([]);
  const [pickerError, setPickerError] = useState('');

  const [host, setHost] = useState('');
  const [port, setPort] = useState(22);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [destination, setDestination] = useState('/home');
  const [checkedDestination, setCheckedDestination] = useState('');

  const [devices, setDevices] = useState<UsbDevice[]>([]);
  const [selectedDevice, setSelectedDevice] = useState('');
  const [formatType, setFormatType] = useState<'ntfs' | 'ext4' | 'exfat'>('ntfs');
  const [volumeLabel, setVolumeLabel] = useState('Backup-Manager');
  const [formatConfirmName, setFormatConfirmName] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [copyStatus, setCopyStatus] = useState<DirectCopyStatus | null>(null);

  const loadPicker = async (path: string) => {
    setPickerError('');
    try {
      const result = await api.getLocalDirectories(path);
      setPickerPath(result.path);
      setPickerDirectories(result.directories);
    } catch (loadError) {
      setPickerError(loadError instanceof Error ? loadError.message : 'Не удалось прочитать каталог.');
    }
  };

  const openPicker = (path = '/home') => {
    setPickerOpen(true);
    void loadPicker(path);
  };

  const refreshSourcesSize = async (nextSources: string[]) => {
    if (nextSources.length === 0) {
      setSourceBytes(0);
      setSourceFiles(0);
      return;
    }
    try {
      const result = await api.getSourceSize(nextSources);
      setSourceBytes(result.bytes);
      setSourceFiles(result.files);
    } catch (sizeError) {
      setError(sizeError instanceof Error ? sizeError.message : 'Не удалось рассчитать размер данных.');
    }
  };

  const addSource = (path: string) => {
    const nextSources = sources.includes(path) ? sources : [...sources, path];
    setSources(nextSources);
    setPickerOpen(false);
    void refreshSourcesSize(nextSources);
  };

  const removeSource = (path: string) => {
    const nextSources = sources.filter(source => source !== path);
    setSources(nextSources);
    void refreshSourcesSize(nextSources);
  };

  const refreshDevices = async () => {
    try {
      setDevices((await api.getUsbDevices()).devices);
      setError('');
    } catch (deviceError) {
      setError(deviceError instanceof Error ? deviceError.message : 'Не удалось получить список USB-накопителей.');
    }
  };

  useEffect(() => {
    if (mode === 'usb') void refreshDevices();
  }, [mode]);

  useEffect(() => {
    if (!copyStatus || copyStatus.status !== 'running') return;
    const timer = window.setInterval(async () => {
      try {
        const next = await api.getDirectCopyStatus(copyStatus.id);
        setCopyStatus(next);
        if (next.status !== 'running') {
          window.clearInterval(timer);
          setBusy(false);
          setPassword('');
          if (next.status === 'success') setMessage(next.message);
          else setError(next.message);
        }
      } catch (statusError) {
        setBusy(false);
        setError(statusError instanceof Error ? statusError.message : 'Не удалось получить статус копирования.');
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [copyStatus?.id, copyStatus?.status]);

  const testSsh = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await api.testSsh(host, port, username, password);
      setMessage('Подключение по SSH проверено успешно.');
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : 'Не удалось подключиться по SSH.');
    } finally {
      setBusy(false);
    }
  };

  const checkDestination = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await api.checkSshDestination(host, port, username, password, destination);
      setCheckedDestination(result.destination);
      setMessage(`Каталог назначения доступен: ${result.destination}`);
    } catch (checkError) {
      setError(checkError instanceof Error ? checkError.message : 'Не удалось проверить каталог назначения.');
    } finally {
      setBusy(false);
    }
  };

  const startSsh = async () => {
    if (sources.length === 0) return setError('Выберите хотя бы один исходный каталог.');
    if (!checkedDestination) return setError('Сначала проверьте целевой каталог.');
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const status = await api.startSshCopy(sources, host, port, username, password, destination);
      setCopyStatus(status);
    } catch (copyError) {
      setBusy(false);
      setPassword('');
      setError(copyError instanceof Error ? copyError.message : 'Не удалось начать копирование по SSH.');
    }
  };

  const startUsb = async () => {
    if (sources.length === 0) return setError('Выберите хотя бы один исходный каталог.');
    if (!selectedDevice) return setError('Выберите USB-накопитель.');
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const status = await api.startUsbCopy(sources, selectedDevice);
      setCopyStatus(status);
    } catch (copyError) {
      setBusy(false);
      setError(copyError instanceof Error ? copyError.message : 'Не удалось начать копирование на USB.');
    }
  };

  const formatUsb = async () => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await api.formatUsbDevice(selectedDevice, formatConfirmName, formatType, volumeLabel);
      setFormatConfirmName('');
      setMessage('Форматирование завершено. Чтобы копировать файлы, накопитель должен быть примонтирован. Если система не примонтировала его автоматически, подключите его через файловый менеджер.');
      await refreshDevices();
    } catch (formatError) {
      setError(formatError instanceof Error ? formatError.message : 'Не удалось отформатировать накопитель.');
    } finally {
      setBusy(false);
    }
  };

  const selected = devices.find(device => device.path === selectedDevice);
  const enoughSpace = Boolean(selected && selected.freeBytes >= sourceBytes);
  const parentPickerPath = pickerPath === '/' ? '/' : pickerPath.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';
  const inputClass = 'w-full px-3 py-2.5 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:border-blue-500 outline-none';

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-800">Резервная копия по SSH/USB</h2>
        <p className="text-slate-500 text-sm mt-1">Копирование нескольких каталогов на удалённый ПК или съёмный накопитель</p>
      </div>

      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {message && <div role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700">{message}</div>}

      <section className="grid grid-cols-1 gap-4 bg-white rounded-xl border border-slate-200 p-5 shadow-sm">
        <div>
          <label className="block text-sm font-medium text-slate-700 mb-1.5">Способ копирования</label>
          <select value={mode} onChange={event => setMode(event.target.value as 'ssh' | 'usb')} className={inputClass}>
            <option value="ssh">Копирование по SSH</option>
            <option value="usb">Копировать на USB</option>
          </select>
        </div>
      </section>

      <section className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-slate-800">Источники</h3>
          <button onClick={() => openPicker('/home')} className="px-3 py-2 bg-slate-100 text-slate-700 rounded-lg text-sm hover:bg-slate-200">
            <i className="fa-solid fa-folder-open mr-2"></i>Добавить каталог
          </button>
        </div>
        {sources.length === 0 ? (
          <p className="text-sm text-slate-500">Каталоги не выбраны.</p>
        ) : (
          <div className="space-y-2">
            {sources.map(source => (
              <div key={source} className="flex items-center gap-3 rounded-lg border border-slate-200 px-3 py-2">
                <i className="fa-solid fa-folder text-amber-500"></i>
                <span className="min-w-0 flex-1 truncate font-mono text-sm">{source}</span>
                <button onClick={() => removeSource(source)} className="text-slate-400 hover:text-red-600" title="Удалить">
                  <i className="fa-solid fa-xmark"></i>
                </button>
              </div>
            ))}
          </div>
        )}
        <p className="text-sm text-slate-600">
          Копируемые данные: <b>{formatSize(sourceBytes)}</b>; файлов: <b>{sourceFiles}</b>
        </p>
        <p className="text-xs text-slate-500">
          Применяются маски исключения из настроек; временные файлы, кэш-каталоги, сокеты и специальные устройства также исключаются.
          {mode === 'usb' && ' Символические ссылки и владельцы/группы не переносятся; для совместимости с exFAT/NTFS и другими ФС без POSIX-метаданных также не сохраняются права, ACL и расширенные атрибуты.'}
        </p>
      </section>

      {mode === 'ssh' && (
        <section className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-4">
          <h3 className="font-semibold text-slate-800">Назначение по SSH</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">IP или имя целевого ПК</label>
              <input value={host} onChange={event => setHost(event.target.value)} placeholder="192.168.1.100" className={`${inputClass} font-mono`} />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Порт SSH</label>
              <input type="number" min={1} max={65535} value={port} onChange={event => setPort(Number(event.target.value))} className={inputClass} />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Пользователь SSH</label>
              <input value={username} onChange={event => setUsername(event.target.value)} placeholder="backup" className={inputClass} />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Пароль</label>
              <input type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="new-password" className={inputClass} />
              <p className="mt-1 text-xs text-slate-500">Пароль не сохраняется в конфигурации и удаляется вместе с временным файлом после операции.</p>
            </div>
            <div className="md:col-span-2">
              <label className="block text-sm font-medium text-slate-700 mb-1.5">Каталог назначения</label>
              <input value={destination} onChange={event => { setDestination(event.target.value); setCheckedDestination(''); }} placeholder="/home/user2/backups" className={`${inputClass} font-mono`} />
              <p className="mt-1 text-xs text-slate-500">Система автоматически создаст внутри него каталог с именем исходного ПК.</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-3">
            <button disabled={busy} onClick={() => void testSsh()} className="px-4 py-2.5 bg-slate-100 text-slate-700 rounded-lg text-sm hover:bg-slate-200 disabled:opacity-50">
              Проверить SSH
            </button>
            <button disabled={busy} onClick={() => void checkDestination()} className="px-4 py-2.5 bg-slate-100 text-slate-700 rounded-lg text-sm hover:bg-slate-200 disabled:opacity-50">
              Проверить назначение
            </button>
            <button
              disabled={busy || sources.length === 0 || !checkedDestination}
              onClick={() => void startSsh()}
              className="px-4 py-2.5 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 disabled:opacity-50"
            >
              Начать копирование
            </button>
          </div>
        </section>
      )}

      {mode === 'usb' && (
        <section className="bg-white rounded-xl border border-slate-200 p-5 shadow-sm space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="font-semibold text-slate-800">USB-накопитель</h3>
            <button onClick={() => void refreshDevices()} className="text-sm text-blue-700 hover:underline">
              <i className="fa-solid fa-arrows-rotate mr-1"></i>Обновить
            </button>
          </div>
          {devices.length === 0 ? (
            <p className="text-sm text-slate-500">Съёмные накопители не найдены.</p>
          ) : (
            <div className="space-y-2">
              {devices.map(device => (
                <label key={device.path} className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3 ${selectedDevice === device.path ? 'border-blue-400 bg-blue-50' : 'border-slate-200'}`}>
                  <input type="radio" name="usb-device" value={device.path} checked={selectedDevice === device.path} onChange={() => setSelectedDevice(device.path)} />
                  <i className="fa-solid fa-hard-drive text-slate-600"></i>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-slate-800">{device.model || device.name}</p>
                    <p className="font-mono text-xs text-slate-500">{device.path} · {device.filesystem || 'без ФС'} · {device.mountPoints.join(', ') || 'не примонтирован'}</p>
                  </div>
                  <div className="text-right text-xs text-slate-600">
                    <p>Свободно {formatSize(device.freeBytes)}</p>
                    <p>Всего {formatSize(device.totalBytes)}</p>
                  </div>
                </label>
              ))}
            </div>
          )}

          {selected && (
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 rounded-lg bg-slate-50 p-4">
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Файловая система</label>
                <select value={formatType} onChange={event => setFormatType(event.target.value as 'ntfs' | 'ext4' | 'exfat')} className={inputClass}>
                  <option value="ntfs">NTFS — совместимость с Windows</option>
                  <option value="exfat">exFAT — совместимость и файлы более 4 ГБ</option>
                  <option value="ext4">ext4 — Linux</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Метка тома</label>
                <input value={volumeLabel} onChange={event => setVolumeLabel(event.target.value)} className={inputClass} />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-600 mb-1">Подтверждение имени</label>
                <input value={formatConfirmName} onChange={event => setFormatConfirmName(event.target.value)} placeholder={selected.name} className={`${inputClass} font-mono`} />
              </div>
              <div className="flex items-end">
                <button
                  disabled={busy || formatConfirmName !== selected.name || !volumeLabel.trim()}
                  onClick={() => void formatUsb()}
                  className="w-full px-3 py-2.5 bg-red-600 text-white rounded-lg text-sm hover:bg-red-700 disabled:opacity-50"
                >
                  Отформатировать
                </button>
              </div>
            </div>
          )}

          {selected && (
            <div className={`rounded-lg border p-3 text-sm ${enoughSpace ? 'border-green-200 bg-green-50 text-green-800' : 'border-red-200 bg-red-50 text-red-700'}`}>
              {enoughSpace
                ? `Места достаточно: свободно ${formatSize(selected.freeBytes)}, нужно ${formatSize(sourceBytes)}.`
                : `Недостаточно места: свободно ${formatSize(selected.freeBytes)}, нужно ${formatSize(sourceBytes)}.`}
            </div>
          )}

          <button
            disabled={busy || sources.length === 0 || !enoughSpace || Boolean(selected?.readonly)}
            onClick={() => void startUsb()}
            className="px-5 py-2.5 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 disabled:opacity-50"
          >
            Начать копирование
          </button>
        </section>
      )}

      {copyStatus && copyStatus.status === 'running' && (
        <section className="bg-white rounded-xl border border-blue-200 p-5 shadow-sm">
          <div className="mb-2 flex items-center justify-between text-sm">
            <span className="font-medium text-slate-700">{copyStatus.message}</span>
            <span className="font-mono text-blue-700">{copyStatus.progress}%</span>
          </div>
          <div className="h-3 overflow-hidden rounded-full bg-slate-200">
            <div className="h-full bg-blue-600 transition-all" style={{ width: `${copyStatus.progress}%` }}></div>
          </div>
        </section>
      )}

      {pickerOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-6">
          <div className="max-h-[80vh] w-full max-w-2xl overflow-hidden rounded-xl bg-white shadow-xl">
            <div className="flex items-center gap-2 border-b p-4">
              <button onClick={() => void loadPicker(parentPickerPath)} className="text-blue-700 hover:underline">
                <i className="fa-solid fa-arrow-up mr-1"></i>Наверх
              </button>
              <span className="min-w-0 flex-1 truncate font-mono text-sm text-slate-500">{pickerPath}</span>
              <button onClick={() => setPickerOpen(false)} className="text-slate-500 hover:text-slate-800">
                <i className="fa-solid fa-xmark"></i>
              </button>
            </div>
            {pickerError && <p role="alert" className="p-4 text-sm text-red-700">{pickerError}</p>}
            <div className="max-h-[60vh] overflow-auto p-3">
              <button onClick={() => addSource(pickerPath)} className="mb-3 w-full rounded-lg bg-blue-600 px-4 py-2.5 text-sm text-white hover:bg-blue-700">
                Выбрать текущий каталог
              </button>
              {pickerDirectories.map(directory => (
                <div key={directory.path} className="flex items-center gap-2 border-b border-slate-100 py-2">
                  <button onClick={() => void loadPicker(directory.path)} className="min-w-0 flex-1 truncate text-left text-sm text-blue-700 hover:underline">
                    <i className="fa-solid fa-folder mr-2 text-amber-500"></i>{directory.name}
                  </button>
                  <button onClick={() => addSource(directory.path)} className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-200">
                    Выбрать
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
