import { type FormEvent, useEffect, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { DialogBody, InfoTip, SimpleSelect } from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import type { GroupSummary, PlanTier } from '@/types';
import { EMAIL_RE, PLAN_TIER_OPTIONS } from '@/utils';

export interface CreateGroupModalProps {
  open?: boolean;
  onClose: () => void;
  onCreated: (group: GroupSummary) => void;
  notify: (msg: string) => void;
}

function detectDefaultTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz.trim().length > 0) return tz.trim();
  } catch {
    // ignore Intl errors in restricted environments
  }
  return 'Asia/Shanghai';
}

export function CreateGroupModal({
  open = true,
  onClose,
  onCreated,
  notify,
}: CreateGroupModalProps) {
  const [name, setName] = useState('');
  const [planTier, setPlanTier] = useState<PlanTier>('ultra_20x');
  const [addSelf, setAddSelf] = useState(true);
  const [selfName, setSelfName] = useState('我');
  const [selfEmail, setSelfEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const nameId = useId();
  const selfNameId = useId();
  const selfEmailId = useId();

  useEffect(() => {
    if (open) {
      setName('');
      setPlanTier('ultra_20x');
      setAddSelf(true);
      setSelfName('我');
      setSelfEmail('');
      setErr(null);
    }
  }, [open]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setErr('请输入家庭组名称');
      return;
    }
    if (addSelf) {
      if (!selfName.trim()) {
        setErr('请输入你的成员昵称');
        return;
      }
      if (!selfEmail.trim() || !EMAIL_RE.test(selfEmail.trim())) {
        setErr('请输入有效的 Google 邮箱（用于 CLI 自动识别账号）');
        return;
      }
    }

    setBusy(true);
    setErr(null);
    try {
      const res = await hubApi.createGroup({
        name: cleanName,
        plan_tier: planTier,
        group_timezone: detectDefaultTimezone(),
        initial_member: addSelf
          ? { display_name: selfName.trim(), google_email: selfEmail.trim().toLowerCase() }
          : null,
      });
      notify(`已创建家庭组「${res.group.group_name}」`);
      onCreated(res.group);
    } catch (error) {
      setErr(error instanceof ApiError ? error.message : '创建家庭组失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose();
      }}
    >
      <DialogContent className="sm:max-w-130">
        <DialogHeader>
          <DialogTitle>新建家庭组</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <DialogBody className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={nameId} className="text-xs font-medium text-muted-foreground">
                家庭组名称
              </label>
              <Input
                id={nameId}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="我家的 Ultra"
                maxLength={64}
                autoFocus
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">订阅套餐</span>
                <InfoTip
                  content="预设金额仅为初始估算基准（非 Google 官方额度），积累 3 段官方快照后将自动校准，也可随时在设置中手动调整。"
                  label="订阅套餐估算基准说明"
                />
              </div>
              <SimpleSelect
                value={planTier}
                options={PLAN_TIER_OPTIONS}
                onValueChange={(val) => setPlanTier(val as PlanTier)}
                ariaLabel="订阅套餐"
              />
            </div>

            <div className="h-px bg-border" />

            <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-foreground select-none">
              <Switch checked={addSelf} onCheckedChange={setAddSelf} />
              <span className="leading-snug">
                同时将我加入为本组成员（方便直接绑定设备统计用量）
              </span>
            </label>

            {addSelf && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={selfNameId} className="text-xs font-medium text-muted-foreground">
                    我的昵称
                  </label>
                  <Input
                    id={selfNameId}
                    type="text"
                    value={selfName}
                    onChange={(e) => setSelfName(e.target.value)}
                    placeholder="例如：Me"
                    maxLength={32}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={selfEmailId}
                    className="text-xs font-medium text-muted-foreground"
                  >
                    Google 邮箱
                  </label>
                  <Input
                    id={selfEmailId}
                    type="email"
                    value={selfEmail}
                    onChange={(e) => setSelfEmail(e.target.value)}
                    placeholder="me@gmail.com"
                  />
                </div>
              </div>
            )}

            {err && (
              <div className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15">
                {err}
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={busy || name.trim().length === 0}>
              {busy ? '创建中…' : '创建家庭组'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
