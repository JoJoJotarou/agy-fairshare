import type { GroupConfig, QuotaWindowRecord } from '@/types';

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
  windows: QuotaWindowRecord[];
}
