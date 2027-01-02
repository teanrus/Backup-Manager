import React, { useCallback, useEffect, useState } from 'react';
import { api, DiagnosticsReport, DiagnosticCheck, formatTimestamp } from './api';

const statusConfig = {
  ok: { icon: 'fa-circle-check', label: 'В норме', classes: 'border-green-200 bg-green-50 text-green-800' },
  info: { icon: 'fa-circle-info', label: 'Информация', classes: 'border-blue-200 bg-blue-50 text-blue-800' },
  warning: { icon: 'fa-triangle-exclamation', label: 'Внимание', classes: 'border-amber-200 bg-amber-50 text-amber-800' },
  error: { icon: 'fa-circle-xmark', label: 'Ошибка', classes: 'border-red-200 bg-red-50 text-red-800' },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  const units = ['КиБ', 'МиБ', 'ГиБ', 'ТиБ'];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(value)} ${units[unitIndex]}`;
}

const CapacityDetails: React.FC<{ check: DiagnosticCheck }> = ({ check }) => {
  if (!check.capacity) return null;
  const { totalBytes, usedBytes, freeBytes } = check.capacity;
  return (
    <dl className="mt-3 grid grid-cols-1 gap-2 text-xs text-slate-600 sm:grid-cols-3">
      <div><dt className="inline text-slate-400">Всего: </dt><dd className="inline font-medium">{formatBytes(totalBytes)}</dd></div>
      {usedBytes !== undefined && <div><dt className="inline text-slate-400">Занято: </dt><dd className="inline font-medium">{formatBytes(usedBytes)}</dd></div>}
      <div><dt className="inline text-slate-400">Свободно: </dt><dd className="inline font-medium">{formatBytes(freeBytes)}</dd></div>
    </dl>
  );
};

export const DiagnosticsPage: React.FC = () => {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const runDiagnostics = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setReport(await api.getDiagnostics());
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : 'Не удалось выполнить диагностику.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void runDiagnostics();
  }, [runDiagnostics]);

  const errors = report?.checks.filter(check => check.status === 'error').length ?? 0;
  const warnings = report?.checks.filter(check => check.status === 'warning').length ?? 0;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-slate-800">Диагностика системы</h2>
          <p className="mt-1 text-sm text-slate-500">Проверка необходимых инструментов, конфигурации и доступности хранилищ.</p>
        </div>
        <button
          type="button"
          onClick={() => void runDiagnostics()}
          disabled={loading}
          className="flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-wait disabled:opacity-60"
        >
          <i className={`fa-solid ${loading ? 'fa-spinner fa-spin' : 'fa-rotate'}`}></i>
          {loading ? 'Проверка…' : 'Запустить проверку'}
        </button>
      </header>

      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>}

      {report && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm">
            <span className="text-slate-600">Последняя проверка: <strong className="font-medium text-slate-800">{formatTimestamp(report.checkedAt)}</strong></span>
            <span className="flex gap-4 text-xs">
              <span className="text-red-700">{errors} ошибок</span>
              <span className="text-amber-700">{warnings} предупреждений</span>
            </span>
          </div>

          <section aria-label="Результаты диагностики" className="space-y-3">
            {report.checks.map(check => {
              const status = statusConfig[check.status];
              return (
                <article key={check.id} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
                  <div className="flex items-start gap-3">
                    <span className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${status.classes}`}>
                      <i className={`fa-solid ${status.icon}`}></i>
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="font-semibold text-slate-800">{check.label}</h3>
                        <span className={`rounded-full border px-2.5 py-1 text-xs font-medium ${status.classes}`}>{status.label}</span>
                      </div>
                      <p className="mt-1 break-words text-sm text-slate-600">{check.message}</p>
                      {check.details && <p className="mt-1 break-words font-mono text-xs text-slate-500">{check.details}</p>}
                      <CapacityDetails check={check} />
                    </div>
                  </div>
                </article>
              );
            })}
          </section>

          <p className="rounded-lg border border-blue-100 bg-blue-50 p-4 text-xs leading-relaxed text-blue-900">
            Проверка SMB выполняет только чтение списка общего ресурса. Проверка свободного места работает только для уже смонтированного настроенного ресурса. Диагностика не монтирует SMB и не выполняет тестовую запись.
          </p>
        </>
      )}
    </div>
  );
};
