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
import { useI18n } from '@/i18n';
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
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [planTier, setPlanTier] = useState<PlanTier>('ultra_20x');
  const [addSelf, setAddSelf] = useState(true);
  const [selfName, setSelfName] = useState(() => t('modals.create.selfNameDefault'));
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
      setSelfName(t('modals.create.selfNameDefault'));
      setSelfEmail('');
      setErr(null);
    }
  }, [open]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setErr(t('modals.create.errName'));
      return;
    }
    if (addSelf) {
      if (!selfName.trim()) {
        setErr(t('modals.create.errSelfName'));
        return;
      }
      if (!selfEmail.trim() || !EMAIL_RE.test(selfEmail.trim())) {
        setErr(t('modals.create.errEmail'));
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
          ? {
              display_name: selfName.trim(),
              google_email: selfEmail.trim().toLowerCase(),
              role: 'admin',
            }
          : null,
      });
      notify(t('modals.create.createdToast', { name: res.group.group_name }));
      onCreated(res.group);
    } catch (error) {
      setErr(error instanceof ApiError ? error.message : t('modals.create.failed'));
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
          <DialogTitle>{t('modals.create.title')}</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <DialogBody className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor={nameId} className="text-xs font-medium text-muted-foreground">
                {t('modals.create.nameLabel')}
              </label>
              <Input
                id={nameId}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('modals.create.namePlaceholder')}
                maxLength={64}
                autoFocus
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('modals.create.planLabel')}
                </span>
                <InfoTip
                  content={t('modals.create.planTip')}
                  label={t('modals.create.planTipLabel')}
                />
              </div>
              <SimpleSelect
                value={planTier}
                options={PLAN_TIER_OPTIONS}
                onValueChange={(val) => setPlanTier(val as PlanTier)}
                ariaLabel={t('modals.create.planAria')}
              />
            </div>

            <div className="h-px bg-border" />

            <label className="inline-flex cursor-pointer items-center gap-2.5 text-sm text-foreground select-none">
              <Switch checked={addSelf} onCheckedChange={setAddSelf} />
              <span className="leading-snug">{t('modals.create.addSelf')}</span>
            </label>

            {addSelf && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={selfNameId} className="text-xs font-medium text-muted-foreground">
                    {t('modals.create.selfNameLabel')}
                  </label>
                  <Input
                    id={selfNameId}
                    type="text"
                    value={selfName}
                    onChange={(e) => setSelfName(e.target.value)}
                    placeholder={t('modals.create.selfNamePlaceholder')}
                    maxLength={32}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={selfEmailId}
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {t('modals.create.emailLabel')}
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
              {t('modals.create.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={busy || name.trim().length === 0}>
              {busy ? t('modals.create.busy') : t('modals.create.submit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
