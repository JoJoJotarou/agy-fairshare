import { AlertsNotifiersCard } from '@/components/settings/AlertsNotifiersCard';
import { GroupBasicCard } from '@/components/settings/GroupBasicCard';
import { SurplusSharingCard } from '@/components/settings/SurplusSharingCard';
import { WindowCapsCard } from '@/components/settings/WindowCapsCard';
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
  return (
    <div className="flex flex-col gap-5">
      <div>
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          {section === 'rules' ? '配额与通知' : '常规设置'}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {section === 'rules'
            ? '配置各模型池窗口估算基准、7 日末期余量共享及告警通知渠道。'
            : '修改当前家庭组的基本信息、日志保留天数与生命周期操作。'}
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
