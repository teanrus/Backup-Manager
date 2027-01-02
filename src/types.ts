export interface SMBConfig {
  server: string;
  share: string;
  username: string;
  password: string;
  passwordConfigured?: boolean;
  domain: string;
  mountPoint: string;
  connected: boolean;
}

export interface BackupJob {
  id: string;
  name: string;
  sourcePath: string;
  mode: BackupMode;
  historyRetention?: number;
  historyRetentionDays?: number;
  archiveRetention?: number;
  archiveRetentionDays?: number;
  storageEstimate?: StorageEstimate;
  enabled: boolean;
  lastRun: string | null;
  lastStatus: 'success' | 'partial' | 'error' | 'running' | 'awaitingConfirmation' | 'cancelled' | 'never';
  verificationStatus: 'not-run' | 'running' | 'success' | 'error';
  syncStatus?: 'running' | 'success' | 'error' | 'cancelled' | 'not-run';
  historyStatus?: 'running' | 'success' | 'skipped' | 'error' | 'cancelled' | 'not-run';
  schedule: ScheduleConfig;
  size: string;
  filesCount: number;
  progress?: number | null;
  progressMessage?: string;
  pendingDeletionApproval?: PendingDeletionApproval;
}

export type NewBackupJob = Omit<
  BackupJob,
  'id' | 'lastRun' | 'lastStatus' | 'size' | 'filesCount' | 'verificationStatus'
>;

export interface PendingDeletionApproval {
  token: string;
  deletionCount: number;
  deletionFileCount: number;
  destinationFileCount: number;
  percentage: number;
  paths: string[];
  omittedCount: number;
}

export type BackupMode = 'sync' | 'history' | 'archive';

export interface ScheduleConfig {
  type: 'manual' | 'hourly' | 'daily' | 'weekly' | 'custom';
  time?: string;
  dayOfWeek?: number;
  cronExpression?: string;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warning' | 'error' | 'success';
  message: string;
  jobName?: string;
}

export interface StorageEstimate {
  transferredBytes: number | null;
  versionBytes: number | null;
  additionalBytes: number | null;
  freeBytes: number | null;
  remainingBytes: number | null;
  capacityError?: string;
  calculatedAt: string;
}

export type Page = 'dashboard' | 'jobs' | 'recovery' | 'direct-copy' | 'smb' | 'schedule' | 'logs' | 'diagnostics' | 'notifications' | 'settings' | 'about';
