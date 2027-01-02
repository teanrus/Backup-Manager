import React, { useEffect, useState } from 'react';
import { api, formatTimestamp, LocalDirectory, RecoveryEntry } from './api';

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} МБ`;
  return `${(bytes / 1024 ** 3).toFixed(1)} ГБ`;
}

export const RecoveryPage: React.FC = () => {
  const [currentPath, setCurrentPath] = useState('');
  const [entries, setEntries] = useState<RecoveryEntry[]>([]);
  const [targetPath, setTargetPath] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyPath, setBusyPath] = useState('');
  const [deletingPath, setDeletingPath] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const [pickerPath, setPickerPath] = useState('/home');
  const [pickerDirectories, setPickerDirectories] = useState<LocalDirectory[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerError, setPickerError] = useState('');
  const [pickerRefresh, setPickerRefresh] = useState(0);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);

  useEffect(() => {
    if (!directoryPickerOpen) return;
    let active = true;
    setPickerLoading(true);
    setPickerError('');
    void api.getLocalDirectories(pickerPath).then(result => {
      if (active) {
        setPickerPath(result.path);
        setPickerDirectories(result.directories);
      }
    }).catch(loadError => {
      if (active) setPickerError(loadError instanceof Error ? loadError.message : 'Не удалось прочитать каталог.');
    }).finally(() => {
      if (active) setPickerLoading(false);
    });
    return () => { active = false; };
  }, [directoryPickerOpen, pickerPath, pickerRefresh]);

  const openDirectoryPicker = () => {
    setPickerPath(targetPath.trim() && targetPath.trim().startsWith('/') ? targetPath.trim() : '/home');
    setNewFolderName('');
    setPickerError('');
    setDirectoryPickerOpen(true);
  };

  const createFolder = async () => {
    const name = newFolderName.trim();
    if (!name) {
      setPickerError('Введите имя нового каталога.');
      return;
    }
    if (name.includes('/') || name === '.' || name === '..') {
      setPickerError('Имя каталога не должно содержать / или ссылаться на родительский каталог.');
      return;
    }
    setCreatingFolder(true);
    setPickerError('');
    try {
      const folderPath = `${pickerPath.replace(/\/+$/, '')}/${name}`.replace(/^\/+/, '/');
      const result = await api.createLocalDirectory(folderPath);
      setPickerPath(result.path);
      setPickerDirectories(current => [...current, { name, path: result.path }].sort((left, right) => left.name.localeCompare(right.name, 'ru')));
      setNewFolderName('');
    } catch (createError) {
      setPickerError(createError instanceof Error ? createError.message : 'Не удалось создать каталог.');
    } finally {
      setCreatingFolder(false);
    }
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void api.getRecoveryEntries(currentPath).then(result => {
      if (active) setEntries(result.entries);
    }).catch(loadError => {
      if (active) setError(loadError instanceof Error ? loadError.message : 'Не удалось прочитать хранилище.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [currentPath]);

  const download = async (entry: RecoveryEntry) => {
    setBusyPath(entry.path);
    setError('');
    try {
      const blob = await api.downloadRecoveryFile(entry.path);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = entry.name;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (downloadError) {
      setError(downloadError instanceof Error ? downloadError.message : 'Не удалось скачать файл.');
    } finally {
      setBusyPath('');
    }
  };

  const restore = async (entry: RecoveryEntry) => {
    if (!targetPath.trim()) {
      setError('Укажите абсолютный путь к пустому каталогу восстановления.');
      return;
    }
    setBusyPath(entry.path);
    setError('');
    setMessage('');
    try {
      await api.restore(entry.path, targetPath.trim());
      setMessage(`Данные восстановлены в ${targetPath.trim()}.`);
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : 'Не удалось восстановить данные.');
    } finally {
      setBusyPath('');
    }
  };

  const verifyRestore = async (entry: RecoveryEntry) => {
    setBusyPath(entry.path);
    setError('');
    setMessage('');
    try {
      await api.verifyRecoveryRestore(entry.path);
      setMessage(`Проверка восстановления «${entry.name}» пройдена. Временные данные удалены.`);
    } catch (verificationError) {
      setError(verificationError instanceof Error ? verificationError.message : 'Не удалось проверить восстановление.');
    } finally {
      setBusyPath('');
    }
  };

  const deleteEntry = async (entry: RecoveryEntry) => {
    const details = entry.type === 'directory'
      ? 'Каталог и всё его содержимое будут удалены без возможности восстановления.'
      : 'Файл будет удалён без возможности восстановления.';
    if (!window.confirm(`Удалить «${entry.name}»?\n\n${details}`)) return;

    setBusyPath(entry.path);
    setDeletingPath(entry.path);
    setError('');
    setMessage('');
    try {
      const operation = await api.deleteRecoveryEntry(entry.path);
      let deletionStatus = operation;
      while (deletionStatus.status === 'running') {
        await new Promise(resolve => window.setTimeout(resolve, 1000));
        deletionStatus = await api.getRecoveryDeletionStatus(operation.id);
      }
      if (deletionStatus.status === 'error') throw new Error(deletionStatus.message);
      setEntries(currentEntries => currentEntries.filter(currentEntry => currentEntry.path !== entry.path));
      setMessage(`«${entry.name}» удалён из хранилища.`);
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : 'Не удалось удалить объект.');
    } finally {
      setBusyPath('');
      setDeletingPath('');
    }
  };

  const parentPath = currentPath.split('/').slice(0, -1).join('/');
  const parentPickerPath = pickerPath === '/'
    ? '/'
    : pickerPath.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-800">Восстановление</h2>
        <p className="text-slate-500 text-sm mt-1">Файлы, каталоги и архивы на SMB-сервере для этой машины</p>
        <p className="text-slate-500 text-xs mt-1">
          Проверка восстановления временно восстанавливает выбранные данные на этот компьютер и удаляет их после проверки; потребуется свободное место по объёму копии.
        </p>
      </div>

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-5">
        <label htmlFor="restore-target" className="block text-sm font-medium text-slate-700 mb-1.5">
          Каталог на этом компьютере для восстановления
        </label>
        <div className="flex gap-2">
          <input
            id="restore-target"
            value={targetPath}
            onChange={event => setTargetPath(event.target.value)}
            placeholder="/home/user/restored"
            className="min-w-0 flex-1 px-3 py-2.5 border border-slate-300 rounded-lg text-sm font-mono focus:ring-2 focus:ring-blue-500 outline-none"
          />
          <button
            type="button"
            onClick={openDirectoryPicker}
            className="shrink-0 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700 hover:bg-slate-200"
          >
            <i className="fa-solid fa-folder-open mr-1"></i>Выбрать
          </button>
        </div>
        <p className="text-xs text-slate-500 mt-1.5">Каталог должен быть пустым. Это предотвращает случайную перезапись существующих файлов.</p>
      </section>

      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {message && <div role="status" className="rounded-lg border border-green-200 bg-green-50 p-3 text-sm text-green-700">{message}</div>}
      {deletingPath && (
        <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
          Удаление выполняется на SMB-сервере. Для большого каталога это может занять некоторое время.
        </div>
      )}

      <section className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="flex items-center gap-2 border-b border-slate-100 p-4 text-sm">
          <button onClick={() => setCurrentPath('')} className="text-blue-700 hover:underline">Хранилище машины</button>
          {currentPath && (
            <>
              <span className="text-slate-400">/</span>
              <button onClick={() => setCurrentPath(parentPath)} className="text-blue-700 hover:underline">
                {currentPath.split('/').pop()}
              </button>
            </>
          )}
          {currentPath && <span className="ml-auto font-mono text-xs text-slate-400">/{currentPath}</span>}
        </div>

        {loading ? (
          <p className="p-8 text-center text-sm text-slate-500">Загрузка содержимого SMB-хранилища…</p>
        ) : entries.length === 0 ? (
          <p className="p-8 text-center text-sm text-slate-500">В этом каталоге пока нет файлов.</p>
        ) : (
          <div className="divide-y divide-slate-100">
            {entries.map(entry => (
              <div key={entry.path} className="flex flex-wrap items-center gap-3 p-4">
                <i className={`fa-solid ${entry.type === 'directory' ? 'fa-folder text-amber-500' : 'fa-file text-slate-400'} w-5`}></i>
                {entry.type === 'directory' ? (
                  <button onClick={() => setCurrentPath(entry.path)} className="min-w-0 flex-1 truncate text-left text-sm font-medium text-blue-700 hover:underline">
                    {entry.name}
                  </button>
                ) : (
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-700">{entry.name}</span>
                )}
                <span className="text-xs text-slate-400">{entry.type === 'file' ? formatSize(entry.size) : 'Каталог'}</span>
                <span className="hidden text-xs text-slate-400 lg:inline">{formatTimestamp(entry.modifiedAt)}</span>
                <button
                  onClick={() => void deleteEntry(entry)}
                  disabled={Boolean(busyPath)}
                  aria-label={`Удалить ${entry.name}`}
                  className="rounded-lg bg-red-50 px-3 py-1.5 text-xs text-red-700 hover:bg-red-100 disabled:opacity-50"
                >
                  <i className="fa-solid fa-trash mr-1"></i>{deletingPath === entry.path ? 'Удаление…' : 'Удалить'}
                </button>
                {entry.type === 'file' && (
                  <button
                    onClick={() => void download(entry)}
                    disabled={busyPath === entry.path}
                    className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-200 disabled:opacity-50"
                  >
                    <i className="fa-solid fa-download mr-1"></i>Скачать
                  </button>
                )}
                <button
                  onClick={() => void verifyRestore(entry)}
                  disabled={Boolean(busyPath)}
                  title="Временно восстановить выбранные данные и проверить, что операция завершается"
                  className="rounded-lg bg-emerald-50 px-3 py-1.5 text-xs text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                >
                  {busyPath === entry.path ? 'Проверка…' : 'Проверить восстановление'}
                </button>
                <button
                  onClick={() => void restore(entry)}
                  disabled={Boolean(busyPath)}
                  className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {busyPath === entry.path ? 'Восстановление…' : 'Восстановить'}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {directoryPickerOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4"
          onMouseDown={event => {
            if (event.target === event.currentTarget) setDirectoryPickerOpen(false);
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="restore-directory-picker-title"
            className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl bg-white shadow-xl"
          >
            <header className="border-b border-slate-200 p-5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h3 id="restore-directory-picker-title" className="font-semibold text-slate-800">Выбор каталога восстановления</h3>
                  <p className="mt-1 break-all font-mono text-xs text-slate-500">{pickerPath}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setDirectoryPickerOpen(false)}
                  aria-label="Закрыть выбор каталога"
                  className="rounded-lg px-2 py-1 text-slate-500 hover:bg-slate-100"
                >
                  <i className="fa-solid fa-xmark"></i>
                </button>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setPickerPath(parentPickerPath)}
                  disabled={pickerPath === '/'}
                  className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-200 disabled:opacity-50"
                >
                  <i className="fa-solid fa-arrow-up mr-1"></i>На уровень выше
                </button>
                <button
                  type="button"
                  onClick={() => setPickerPath('/home')}
                  disabled={pickerPath === '/home'}
                  className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-200 disabled:opacity-50"
                >
                  Домашние каталоги (/home)
                </button>
                <button
                  type="button"
                  onClick={() => setPickerPath('/')}
                  disabled={pickerPath === '/'}
                  className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-200 disabled:opacity-50"
                >
                  Корень файловой системы (/)
                </button>
              </div>
            </header>

            <div className="border-b border-slate-100 p-4">
              <label htmlFor="new-recovery-folder" className="mb-1.5 block text-xs font-medium text-slate-600">
                Создать новый каталог внутри выбранного
              </label>
              <div className="flex gap-2">
                <input
                  id="new-recovery-folder"
                  value={newFolderName}
                  onChange={event => setNewFolderName(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') void createFolder();
                  }}
                  placeholder="Имя каталога"
                  disabled={pickerLoading || Boolean(pickerError) || creatingFolder}
                  className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500"
                />
                <button
                  type="button"
                  onClick={() => void createFolder()}
                  disabled={pickerLoading || Boolean(pickerError) || creatingFolder || !newFolderName.trim()}
                  className="rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700 hover:bg-slate-200 disabled:opacity-50"
                >
                  <i className="fa-solid fa-folder-plus mr-1"></i>{creatingFolder ? 'Создание…' : 'Создать'}
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {pickerError ? (
                <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
                  <p>{pickerError}</p>
                  <button type="button" onClick={() => setPickerRefresh(refresh => refresh + 1)} className="mt-2 font-medium underline">
                    Повторить загрузку
                  </button>
                </div>
              ) : pickerLoading ? (
                <p className="p-8 text-center text-sm text-slate-500">Загрузка каталогов…</p>
              ) : pickerDirectories.length === 0 ? (
                <p className="p-8 text-center text-sm text-slate-500">В этом каталоге нет вложенных папок.</p>
              ) : (
                <div className="divide-y divide-slate-100">
                  {pickerDirectories.map(directory => (
                    <button
                      type="button"
                      key={directory.path}
                      onClick={() => setPickerPath(directory.path)}
                      className="flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-sm text-slate-700 hover:bg-blue-50"
                    >
                      <i className="fa-solid fa-folder text-amber-500"></i>
                      <span className="break-all">{directory.name}</span>
                      <i className="fa-solid fa-chevron-right ml-auto text-xs text-slate-400"></i>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 p-4">
              <button type="button" onClick={() => setDirectoryPickerOpen(false)} className="rounded-lg bg-slate-100 px-4 py-2 text-sm text-slate-700 hover:bg-slate-200">
                Отмена
              </button>
              <button
                type="button"
                onClick={() => {
                  setTargetPath(pickerPath);
                  setDirectoryPickerOpen(false);
                }}
                disabled={pickerLoading || Boolean(pickerError) || pickerPath === '/'}
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700 disabled:opacity-50"
              >
                Выбрать этот каталог
              </button>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
};
