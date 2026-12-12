import type { AdminCalibrationResponse, GroupConfig } from '@/types';

export type GroupSettingsSection = 'rules' | 'general';

export interface GroupSettingsCardProps {
  section: GroupSettingsSection;
  groupId: string;
  groupConfig: GroupConfig;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

export interface GroupBasicCardProps extends GroupSettingsCardProps {
  isOperator?: boolean;
  onGroupDeleted: () => Promise<void>;
}

export interface WindowCapsCardProps extends GroupSettingsCardProps {
  calibration: AdminCalibrationResponse | null;
  calibrationLoading?: boolean;
  calibrationError?: unknown;
  onRetryCalibration?: () => Promise<void>;
}
