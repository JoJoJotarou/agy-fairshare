import { type FormEvent, useEffect, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { DialogBody, InfoTip, SimpleSelect, UserAvatar } from '@/components/shared/AppPrimitives';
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
  operatorDisplayName?: string | null;
  operatorNamed?: boolean;
  operatorFreeEmails?: string[];
  onClose: () => void;
  onCreated: (group: GroupSummary) => void;
  notify: (msg: string) => void;
}

export function CreateGroupModal({
  open = true,
  operatorDisplayName = null,
  operatorNamed = false,
  operatorFreeEmails = [],
  onClose,
  onCreated,
  notify,
}: CreateGroupModalProps) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [planTier, setPlanTier] = useState<PlanTier>('ultra_20x');
  const [selfName, setSelfName] = useState(() => t('modals.create.selfNameDefault'));
  const [selfEmail, setSelfEmail] = useState('');
  const [managerUsesQuota, setManagerUsesQuota] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const nameId = useId();
  const planLabelId = useId();
  const selfNameId = useId();
  const selfEmailId = useId();
  const managerUsesQuotaId = useId();
  const managerUsesQuotaDescId = useId();

  useEffect(() => {
    if (open) {
      setName('');
      setPlanTier('ultra_20x');
      setSelfName(
        operatorNamed && operatorDisplayName?.trim()
          ? operatorDisplayName.trim()
          : t('modals.create.selfNameDefault'),
      );
      setSelfEmail('');
      setManagerUsesQuota(true);
      setErr(null);
    }
  }, [open, operatorNamed, operatorDisplayName, t]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setErr(t('modals.create.errName'));
      return;
    }
    const cleanSelfName = selfName.trim();
    if (!operatorNamed && !cleanSelfName) {
      setErr(t('modals.create.errSelfName'));
      return;
    }
    const cleanSelfEmail = selfEmail.trim().toLowerCase();
    if (!cleanSelfEmail || !EMAIL_RE.test(cleanSelfEmail)) {
      setErr(t('modals.create.errEmail'));
      return;
    }

    setBusy(true);
    setErr(null);
    try {
      const res = await hubApi.createGroup({
        name: cleanName,
        plan_tier: planTier,
        initial_member: {
          ...(!operatorNamed ? { display_name: cleanSelfName } : {}),
          google_email: cleanSelfEmail,
          role: 'admin',
          status: managerUsesQuota ? 'active' : 'paused',
        },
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
              <label htmlFor={nameId} className="w-fit text-xs font-medium text-muted-foreground">
                {t('modals.create.nameLabel')}
              </label>
              <Input
                id={nameId}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('modals.create.namePlaceholder')}
                maxLength={64}
                required
                autoFocus
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-1.5">
                <span id={planLabelId} className="w-fit text-xs font-medium text-muted-foreground">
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
                ariaLabelledBy={planLabelId}
              />
            </div>

            <div className="h-px bg-border" />

            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('modals.create.managerSectionTitle')}
                </span>
              </div>

              {operatorNamed ? (
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-3 rounded-xl bg-muted/50 px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <UserAvatar size="xs" name={operatorDisplayName} isAdmin showAdminBadge />
                      <span className="truncate text-sm font-medium text-foreground">
                        {operatorDisplayName || t('header.account.admin')}
                      </span>
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {t('modals.create.reusingGlobalNameHint')}
                    </span>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={selfEmailId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('modals.create.emailLabel')}
                    </label>
                    <Input
                      id={selfEmailId}
                      type="email"
                      value={selfEmail}
                      onChange={(e) => setSelfEmail(e.target.value)}
                      placeholder="me@gmail.com"
                      required
                    />
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={selfNameId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('modals.create.selfNameLabel')}
                    </label>
                    <Input
                      id={selfNameId}
                      type="text"
                      value={selfName}
                      onChange={(e) => setSelfName(e.target.value)}
                      placeholder={t('modals.create.selfNamePlaceholder')}
                      maxLength={32}
                      required
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <label
                      htmlFor={selfEmailId}
                      className="w-fit text-xs font-medium text-muted-foreground"
                    >
                      {t('modals.create.emailLabel')}
                    </label>
                    <Input
                      id={selfEmailId}
                      type="email"
                      value={selfEmail}
                      onChange={(e) => setSelfEmail(e.target.value)}
                      placeholder="me@gmail.com"
                      required
                    />
                  </div>
                </div>
              )}

              {operatorFreeEmails.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">
                    {t('modals.create.freeEmailsLabel')}
                  </span>
                  {operatorFreeEmails.map((email) => {
                    const isSelected = selfEmail.trim().toLowerCase() === email;
                    return (
                      <Button
                        key={email}
                        type="button"
                        size="xs"
                        variant={isSelected ? 'pill-toggle-active' : 'surface-chip'}
                        onClick={() => {
                          setSelfEmail(email);
                          if (err) setErr(null);
                        }}
                      >
                        <span className="mono">{email}</span>
                      </Button>
                    );
                  })}
                </div>
              )}

              <div className="flex items-start justify-between gap-3 rounded-xl border border-border bg-muted/40 px-3.5 py-3">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor={managerUsesQuotaId}
                    className="cursor-pointer text-sm font-medium text-foreground"
                  >
                    {t('modals.create.managerUsesQuota')}
                  </label>
                  <p
                    id={managerUsesQuotaDescId}
                    className="mt-0.5 text-xs leading-relaxed text-muted-foreground"
                  >
                    {t('modals.create.managerUsesQuotaHint')}
                  </p>
                </div>
                <Switch
                  id={managerUsesQuotaId}
                  aria-describedby={managerUsesQuotaDescId}
                  size="sm"
                  checked={managerUsesQuota}
                  onCheckedChange={setManagerUsesQuota}
                  className="mt-0.5 shrink-0"
                />
              </div>
            </div>

            {err && (
              <div
                role="alert"
                className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15"
              >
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
