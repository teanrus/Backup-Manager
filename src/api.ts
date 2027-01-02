import { BackupJob, LogEntry, NewBackupJob, SMBConfig } from './types';

export interface BackupSettings {
  compression: boolean;
  deleteExtra: boolean;
  verbose: boolean;
  inPlace: boolean;
  deleteDelay: boolean;
  excludeLargeFiles: boolean;
  maxFileSizeMB: number;
  excludePatterns: string[];
  bandwidthLimit: number;
  retries: number;
  notifyEmail: string;
  notifyLevel: 'all' | 'warnings_errors' | 'errors_only';
  smtpEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUsername: string;
  smtpPassword: string;
  smtpPasswordConfigured?: boolean;
  smtpAvailable?: boolean;
  smtpUnavailableReason?: string;
  webhookEnabled: boolean;
  webhookUrl: string;
  webhookSecret: string;
  webhookSecretConfigured?: boolean;
  webhookAllowPrivateNetwork: boolean;
  hookEnabled: boolean;
  hookScriptPath: string;
  logRetention: number;
  parallelJobs: number;
}

export interface AppState {
  jobs: BackupJob[];
  logs: LogEntry[];
  smbConfig: SMBConfig;
  settings: BackupSettings;
  backend: {
    platform: string;
    canRunBackups: boolean;
  };
}

export type LogClearRequest = { all: true } | { from: string; to: string };

export interface SettingsExport {
  format: 'backup-manager-settings';
  version: 1;
  exportedAt: string;
  settings: Omit<BackupSettings, 'smtpPassword' | 'webhookSecret'>;
  smbConfig: Omit<SMBConfig, 'password'> & { password: '' };
  jobs: Array<Pick<
    BackupJob,
    'name' | 'sourcePath' | 'enabled' | 'schedule' | 'mode' |
    'historyRetention' | 'historyRetentionDays' | 'archiveRetention' | 'archiveRetentionDays'
  >>;
}

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: 'ok' | 'info' | 'warning' | 'error';
  message: string;
  details?: string;
  capacity?: {
    totalBytes: number;
    usedBytes?: number;
    freeBytes: number;
  };
}

export interface DiagnosticsReport {
  checkedAt: string;
  checks: DiagnosticCheck[];
}

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  format: 'deb' | 'rpm';
  canInstall: boolean;
  installUnavailableReason: string;
  releaseUrl: string;
  assetName: string;
}

export interface UpdateInstallStatus {
  status: 'idle' | 'installing' | 'installed' | 'failed';
  targetVersion?: string;
  unitName?: string;
  exitCode?: number;
  error?: string;
  startedAt?: string;
  completedAt?: string;
}

export type SmbSpace =
  | { available: false }
  | {
    available: true;
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
    machineName: string;
    machineUsedBytes: number;
  };

export interface RecoveryEntry {
  name: string;
  path: string;
  type: 'directory' | 'file';
  size: number;
  modifiedAt: string;
}

export interface RecoveryDeletionStatus {
  id: string;
  status: 'running' | 'success' | 'error';
  message: string;
}

export interface UsbDevice {
  name: string;
  path: string;
  model: string;
  serial: string;
  sizeBytes: number;
  freeBytes: number;
  totalBytes: number;
  filesystem: string | null;
  mountPoints: string[];
  readonly: boolean;
  removable: boolean;
}

export interface DirectCopyStatus {
  id: string;
  type: 'ssh' | 'usb';
  status: 'running' | 'success' | 'error';
  progress: number;
  message: string;
  bytes: number;
}

export interface LocalDirectory {
  name: string;
  path: string;
}

export function formatTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? timestamp : date.toLocaleString('ru-RU');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ', 'ПБ'];
  let value = bytes;
  let unitIndex = -1;
  do {
    value /= 1024;
    unitIndex += 1;
  } while (value >= 1024 && unitIndex < units.length - 1);
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });

  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    throw new Error(
      `API вернул не JSON (HTTP ${response.status}). Проверьте первоначальную настройку и состояние служб backup-manager-api и nginx.`,
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new Error(`API вернул некорректный JSON (HTTP ${response.status}).`);
  }

  if (!response.ok) {
    const error = body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
      ? body.error
      : `Ошибка запроса (${response.status}).`;
    throw new Error(error);
  }
  return body as T;
}

export const api = {
  getState: () => request<AppState>('/api/state'),
  exportSettings: () => request<SettingsExport>('/api/settings/export'),
  importSettings: (settings: unknown) =>
    request<{ ok: boolean; jobsImported: number }>('/api/settings/import', {
      method: 'POST',
      body: JSON.stringify(settings),
    }),
  testEmail: () => request<{ ok: boolean }>('/api/settings/test-email', { method: 'POST' }),
  testWebhook: () => request<{ ok: boolean }>('/api/settings/test-webhook', { method: 'POST' }),
  testHook: () => request<{ ok: boolean }>('/api/settings/test-hook', { method: 'POST' }),
  checkForUpdate: () => request<UpdateInfo>('/api/updates'),
  installUpdate: () => request<UpdateInstallStatus>('/api/updates/install', { method: 'POST' }),
  getUpdateStatus: () => request<UpdateInstallStatus>('/api/updates/status'),
  getDiagnostics: () => request<DiagnosticsReport>('/api/diagnostics'),
  getSmbSpace: () => request<SmbSpace>('/api/smb/space'),
  getLocalDirectories: (directoryPath: string) =>
    request<{ path: string; directories: LocalDirectory[] }>(
      `/api/directories?path=${encodeURIComponent(directoryPath)}`,
    ),
  createLocalDirectory: (directoryPath: string) =>
    request<{ path: string }>('/api/directories', {
      method: 'POST',
      body: JSON.stringify({ path: directoryPath }),
    }),
  getSourceSize: (sources: string[]) =>
    request<{ bytes: number; files: number }>('/api/direct-copy/source-size', {
      method: 'POST',
      body: JSON.stringify({ sources }),
    }),
  getUsbDevices: () =>
    request<{ devices: UsbDevice[] }>('/api/direct-copy/usb/devices'),
  testSsh: (host: string, port: number, username: string, password: string) =>
    request<{ available: boolean }>('/api/direct-copy/ssh/test', {
      method: 'POST',
      body: JSON.stringify({ host, port, username, password }),
    }),
  checkSshDestination: (host: string, port: number, username: string, password: string, destination: string) =>
    request<{ available: boolean; destination: string }>('/api/direct-copy/ssh/check-destination', {
      method: 'POST',
      body: JSON.stringify({ host, port, username, password, destination }),
    }),
  startSshCopy: (sources: string[], host: string, port: number, username: string, password: string, destination: string) =>
    request<DirectCopyStatus>('/api/direct-copy/ssh', {
      method: 'POST',
      body: JSON.stringify({ sources, host, port, username, password, destination }),
    }),
  startUsbCopy: (sources: string[], device: string) =>
    request<DirectCopyStatus>('/api/direct-copy/usb/copy', {
      method: 'POST',
      body: JSON.stringify({ sources, device }),
    }),
  formatUsbDevice: (device: string, confirmName: string, format: 'ntfs' | 'ext4' | 'exfat', volumeLabel: string) =>
    request<{ ok: boolean }>('/api/direct-copy/usb/format', {
      method: 'POST',
      body: JSON.stringify({ device, confirmName, format, volumeLabel }),
    }),
  getDirectCopyStatus: (id: string) =>
    request<DirectCopyStatus>(`/api/direct-copy/status?id=${encodeURIComponent(id)}`),
  addJob: (job: NewBackupJob) =>
    request<BackupJob>('/api/jobs', { method: 'POST', body: JSON.stringify(job) }),
  updateJob: (id: string, changes: Partial<Pick<BackupJob, 'enabled' | 'schedule' | 'name' | 'sourcePath' | 'mode' | 'historyRetention' | 'historyRetentionDays' | 'archiveRetention' | 'archiveRetentionDays'>>) =>
    request<BackupJob>(`/api/jobs/${id}`, { method: 'PATCH', body: JSON.stringify(changes) }),
  deleteJob: (id: string) =>
    request<{ ok: boolean }>(`/api/jobs/${id}`, { method: 'DELETE' }),
  clearLogs: (selection: LogClearRequest) =>
    request<{ ok: boolean; deletedCount: number }>('/api/logs', {
      method: 'DELETE',
      body: JSON.stringify(selection),
    }),
  runJob: (id: string) =>
    request<{ accepted: boolean }>(`/api/jobs/${id}/run`, { method: 'POST' }),
  confirmDeletion: (id: string, token: string) =>
    request<{ accepted: boolean }>(`/api/jobs/${id}/confirm-deletion`, {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  cancelDeletion: (id: string, token: string) =>
    request<{ accepted: boolean }>(`/api/jobs/${id}/cancel-deletion`, {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  dryRunJob: (id: string) =>
    request<{ accepted: boolean }>(`/api/jobs/${id}/dry-run`, { method: 'POST' }),
  stopJob: (id: string) =>
    request<{ accepted: boolean }>(`/api/jobs/${id}/stop`, { method: 'POST' }),
  getRecoveryEntries: (relativePath = '') =>
    request<{ path: string; entries: RecoveryEntry[] }>(`/api/recovery?path=${encodeURIComponent(relativePath)}`),
  deleteRecoveryEntry: (relativePath: string) =>
    request<RecoveryDeletionStatus>(`/api/recovery?path=${encodeURIComponent(relativePath)}`, { method: 'DELETE' }),
  getRecoveryDeletionStatus: (id: string) =>
    request<RecoveryDeletionStatus>(`/api/recovery/delete-status?id=${encodeURIComponent(id)}`),
  restore: (relativePath: string, targetPath: string) =>
    request<{ ok: boolean }>('/api/recovery/restore', {
      method: 'POST',
      body: JSON.stringify({ path: relativePath, targetPath }),
    }),
  verifyRecoveryRestore: (relativePath: string) =>
    request<{ ok: boolean }>('/api/recovery/verify', {
      method: 'POST',
      body: JSON.stringify({ path: relativePath }),
    }),
  downloadRecoveryFile: async (relativePath: string): Promise<Blob> => {
    const response = await fetch(`/api/recovery/download?path=${encodeURIComponent(relativePath)}`);
    if (!response.ok) {
      let error = `Ошибка загрузки (${response.status}).`;
      try {
        const body = await response.json();
        if (typeof body.error === 'string') error = body.error;
      } catch {
        // Keep the HTTP error when the response is not JSON.
      }
      throw new Error(error);
    }
    return response.blob();
  },
  saveSmb: (config: SMBConfig) =>
    request<SMBConfig>('/api/smb', { method: 'PUT', body: JSON.stringify(config) }),
  testSmb: () => request<{ connected: boolean }>('/api/smb/test', { method: 'POST' }),
  saveSettings: (settings: BackupSettings) =>
    request<BackupSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(settings) }),
};
