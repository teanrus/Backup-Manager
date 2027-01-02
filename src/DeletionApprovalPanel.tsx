import React from 'react';
import { PendingDeletionApproval } from './types';

interface DeletionApprovalPanelProps {
  approval: PendingDeletionApproval;
  onConfirm: () => void;
  onCancel: () => void;
  disabled?: boolean;
}

export const DeletionApprovalPanel: React.FC<DeletionApprovalPanelProps> = ({
  approval, onConfirm, onCancel, disabled = false,
}) => (
  <section className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3" role="alert">
    <p className="text-sm font-semibold text-amber-900">
      Обнаружено удаление {approval.deletionFileCount.toLocaleString()} файлов из {approval.destinationFileCount.toLocaleString()} в копии
      ({approval.percentage.toFixed(1)}%).
    </p>
    <p className="mt-1 text-xs text-amber-800">Задание остановлено до подтверждения. Проверьте список перед продолжением.</p>
    <details className="mt-2">
      <summary className="cursor-pointer text-sm font-medium text-amber-900">Посмотреть список удаляемых файлов</summary>
      <ul className="mt-2 max-h-48 overflow-auto rounded bg-white p-2 font-mono text-xs text-slate-700">
        {approval.paths.map((filePath, index) => <li key={`${index}-${filePath}`} className="break-all">{filePath}</li>)}
        {approval.omittedCount > 0 && <li className="mt-1 text-slate-500">… и ещё {approval.omittedCount} записей</li>}
      </ul>
    </details>
    <div className="mt-3 flex gap-2">
      <button
        type="button"
        onClick={onConfirm}
        disabled={disabled}
        className="rounded bg-amber-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-800 disabled:opacity-50"
      >
        Продолжить
      </button>
      <button
        type="button"
        onClick={onCancel}
        disabled={disabled}
        className="rounded bg-white px-3 py-1.5 text-xs font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-100 disabled:opacity-50"
      >
        Отменить
      </button>
    </div>
  </section>
);
