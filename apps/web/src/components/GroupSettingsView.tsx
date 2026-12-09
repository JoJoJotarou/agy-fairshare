import { AlertsNotifiersCard } from '@/components/settings/AlertsNotifiersCard';
import { GroupBasicCard } from '@/components/settings/GroupBasicCard';
import { SurplusSharingCard } from '@/components/settings/SurplusSharingCard';
import { WindowCapsCard } from '@/components/settings/WindowCapsCard';
import { useI18n } from '@/i18n';
import type { GroupConfig, QuotaWindowRecord } from '@/types';

interface GroupSettingsViewProps {
  section: 'rules' | 'general';
  groupId: string;
  groupConfig: GroupConfig;
  windows: QuotaWindowRecord[];
  isOperator?: boolean;
  onRefresh: () => Promise<void>;
  onGroupDeleted: () => Promise<void>;
  notify: (msg: string) => void;
}

export function GroupSettingsView({
  section,
  groupId,
  groupConfig,
  windows,
  isOperator = true,
  onRefresh,
  onGroupDeleted,
  notify,
}: GroupSettingsViewProps) {
  const { t } = useI18n();

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          {section === 'rules' ? t('settings.group.titleRules') : t('settings.group.titleGeneral')}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {section === 'rules' ? t('settings.group.descRules') : t('settings.group.descGeneral')}
        </p>
      </div>

      <GroupBasicCard
        section={section}
        groupId={groupId}
        groupConfig={groupConfig}
        isOperator={isOperator}
        onRefresh={onRefresh}
        onGroupDeleted={onGroupDeleted}
        notify={notify}
      />

      <WindowCapsCard
        section={section}
        groupId={groupId}
        groupConfig={groupConfig}
        windows={windows}
        onRefresh={onRefresh}
        notify={notify}
      />

      <SurplusSharingCard
        section={section}
        groupId={groupId}
        groupConfig={groupConfig}
        onRefresh={onRefresh}
        notify={notify}
      />

      <AlertsNotifiersCard
        section={section}
        groupId={groupId}
        groupConfig={groupConfig}
        onRefresh={onRefresh}
        notify={notify}
      />
    </div>
  );
}
