import { useEffect, useRef, useState } from 'react';
import { CopyIconButton, DialogBody } from '@/components/shared/AppPrimitives';
import { ClientSourceIcon } from '@/components/shared/BrandIcons';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { type MessageKey, useI18n } from '@/i18n';
import type { ClientApp } from '@/types';
import { buildEnrollCommand } from '@/utils';

export interface EnrollCommandModalProps {
  open: boolean;
  enrollCode: string;
  email?: string | null;
  memberName?: string;
  expiresAt?: string;
  onClose: () => void;
  notify: (msg: string) => void;
}

type OsKind = 'unix' | 'windows';

function detectIsWindows(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = (navigator.userAgent || '').toLowerCase();
  const plat = (navigator.platform || '').toLowerCase();
  return ua.includes('windows') || plat.includes('win');
}

function formatExpiryLabel(expiresAt?: string): string | null {
  if (!expiresAt) return null;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${mo}-${day} ${hh}:${mm}`;
}

export function EnrollCommandModal({
  open,
  enrollCode,
  email,
  memberName,
  expiresAt,
  onClose,
  notify,
}: EnrollCommandModalProps) {
  const { t } = useI18n();
  const [osTab, setOsTab] = useState<OsKind>(() => (detectIsWindows() ? 'windows' : 'unix'));

  const installCmd =
    osTab === 'windows'
      ? 'irm https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.ps1 | iex'
      : 'curl -fsSL https://raw.githubusercontent.com/JoJoJotarou/agy-fairshare/main/scripts/install.sh | sh';
  const enrollCmd = buildEnrollCommand(enrollCode);
  const pluginCmd =
    osTab === 'windows'
      ? 'agy-fairshare install-plugin; agy-fairshare service install'
      : 'agy-fairshare install-plugin && agy-fairshare service install';
  const expiryHint = formatExpiryLabel(expiresAt);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="sm:max-w-140">
        <DialogHeader>
          <DialogTitle>
            {memberName
              ? t('modals.enroll.titleFor', { name: memberName })
              : t('modals.enroll.titleMine')}
          </DialogTitle>
          {email && <DialogDescription mono>{email}</DialogDescription>}
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4 overscroll-contain">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-muted-foreground">
              {t('modals.enroll.osLabel')}
            </span>
            <Tabs value={osTab} onValueChange={(v) => setOsTab(v as OsKind)}>
              <TabsList aria-label={t('modals.enroll.osAria')}>
                <TabsTrigger value="unix">macOS / Linux</TabsTrigger>
                <TabsTrigger value="windows">Windows</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <div className="flex flex-col gap-3.5">
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <span className="tnum inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
                  1
                </span>
                <span className="text-sm font-medium text-foreground">
                  {t('modals.enroll.step1')}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-2 pr-2 pl-3">
                <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                  {installCmd}
                </code>
                <CopyIconButton
                  text={installCmd}
                  label={t('modals.enroll.copyInstallAria')}
                  variant="secondary"
                  size="icon-xs"
                  onCopied={(ok) =>
                    notify(
                      ok
                        ? t('modals.enroll.copiedInstallToast')
                        : t('modals.enroll.copyFailedToast'),
                    )
                  }
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <span className="tnum inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
                  2
                </span>
                <span className="text-sm font-medium text-foreground">
                  {expiryHint
                    ? t('modals.enroll.step2', {
                        expiry: t('modals.enroll.expiresAt', { time: expiryHint }),
                      })
                    : t('modals.enroll.step2Fallback')}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-2 pr-2 pl-3">
                <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                  {enrollCmd}
                </code>
                <CopyIconButton
                  text={enrollCmd}
                  label={t('modals.enroll.copyEnrollAria')}
                  variant="default"
                  size="icon-xs"
                  onCopied={(ok) =>
                    notify(
                      ok
                        ? t('modals.enroll.copiedEnrollToast')
                        : t('modals.enroll.copyFailedToast'),
                    )
                  }
                />
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t('modals.enroll.hintSingle')}
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <span className="tnum inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
                  3
                </span>
                <span className="text-sm font-medium text-foreground">
                  {t('modals.enroll.step3')}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-2 pr-2 pl-3">
                <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                  {pluginCmd}
                </code>
                <CopyIconButton
                  text={pluginCmd}
                  label={t('modals.enroll.copyPluginAria')}
                  variant="secondary"
                  size="icon-xs"
                  onCopied={(ok) =>
                    notify(
                      ok
                        ? t('modals.enroll.copiedPluginToast')
                        : t('modals.enroll.copyFailedToast'),
                    )
                  }
                />
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-border bg-muted/70 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
            {email ? (
              <>
                {t('modals.enroll.noteEmailPre')}
                <code className="mono text-foreground">{email}</code>
                {t('modals.enroll.noteEmailPost')}
              </>
            ) : (
              <>{t('modals.enroll.noteNoEmail')}</>
            )}
            {t('modals.enroll.multiAccountPre')}
            <strong className="text-foreground">T3 Code</strong>
            {t('modals.enroll.multiAccountMid')}
            <strong className="text-foreground">Antigravity CLI</strong>
            {t('modals.enroll.multiAccountAfterCli')}
            <code className="mono text-foreground">AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1</code>
            {t('modals.enroll.multiAccountTail')}
            <code className="mono text-foreground">agy-fairshare doctor</code>
            {t('modals.enroll.multiAccountEnd')}
          </div>
        </DialogBody>

        <DialogFooter>
          <Button type="button" variant="default" size="sm" onClick={onClose}>
            {t('modals.enroll.done')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface HelpGuideModalProps {
  open: boolean;
  onClose: () => void;
  notify: (msg: string) => void;
}

type HelpTab = 'clients' | 'commands' | 'privacy';

const CLIENT_GUIDES: Array<{ source: ClientApp; title: string }> = [
  { source: 'antigravity-app', title: 'Antigravity App' },
  { source: 'antigravity-ide', title: 'Antigravity IDE' },
  { source: 'antigravity-cli', title: 'Antigravity CLI' },
  { source: 't3-code', title: 'T3 Code' },
];

function GuideBody({ source }: { source: ClientApp }) {
  const { t } = useI18n();

  if (source === 'antigravity-ide') {
    return (
      <>
        {t('guide.clients.idePrefix')}
        <code className="mono text-foreground">~/.gemini/antigravity/brain</code>
        {t('guide.clients.ideMid')}
        <code className="mono text-foreground">install-plugin</code>
        {t('guide.clients.ideSuffix')}
      </>
    );
  }

  if (source === 'antigravity-cli') {
    return (
      <>
        {t('guide.clients.cliPrefix')}
        <code className="mono text-foreground">enroll</code>
        {t('guide.clients.cliMid')}
        <code className="mono text-foreground">AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1</code>
        {t('guide.clients.cliSuffix')}
      </>
    );
  }

  return <>{t(source === 't3-code' ? 'guide.clients.t3Body' : 'guide.clients.appBody')}</>;
}

const QUICK_COMMANDS: Array<{ cmd: string; descKey: MessageKey }> = [
  { cmd: 'agy-fairshare doctor', descKey: 'guide.cmd.doctor' },
  { cmd: 'agy-fairshare status', descKey: 'guide.cmd.status' },
  { cmd: 'agy-fairshare service status', descKey: 'guide.cmd.serviceStatus' },
  { cmd: 'agy-fairshare service logs -n 50', descKey: 'guide.cmd.serviceLogs' },
  {
    cmd: 'agy-fairshare backfill --since "2026-12-01T00:00:00+08:00" --dry-run',
    descKey: 'guide.cmd.backfillPreview',
  },
  {
    cmd: 'agy-fairshare backfill --list',
    descKey: 'guide.cmd.backfillList',
  },
  {
    cmd: 'agy-fairshare uninstall --purge',
    descKey: 'guide.cmd.uninstall',
  },
];

export function HelpGuideModal({ open, onClose, notify }: HelpGuideModalProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<HelpTab>('clients');
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [tab, open]);

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent className="sm:max-w-165">
        <DialogHeader>
          <DialogTitle>{t('guide.title')}</DialogTitle>
          <DialogDescription>{t('guide.desc')}</DialogDescription>
        </DialogHeader>

        <div className="shrink-0 border-b border-border px-5 py-2.5">
          <Tabs value={tab} onValueChange={(v) => setTab(v as HelpTab)}>
            <TabsList aria-label={t('guide.tabsAria')}>
              <TabsTrigger value="clients">{t('guide.tab.clients')}</TabsTrigger>
              <TabsTrigger value="commands">{t('guide.tab.commands')}</TabsTrigger>
              <TabsTrigger value="privacy">{t('guide.tab.privacy')}</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <DialogBody ref={bodyRef} className="overscroll-contain">
          {tab === 'clients' && (
            <div key="clients" className="animate-tab-in flex flex-col gap-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-border bg-card p-3.5">
                  <div className="text-sm font-semibold text-foreground">
                    {t('guide.singleModeTitle')}
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    {t('guide.singleModePre')}
                    <code className="mono text-foreground">enroll</code>
                    {t('guide.singleModeMid')}
                  </p>
                </div>
                <div className="rounded-xl border border-border bg-card p-3.5">
                  <div className="text-sm font-semibold text-foreground">
                    {t('guide.multiModeTitle')}
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    {t('guide.multiModePre')}
                    <code className="mono text-foreground">agy-fairshare install-plugin</code>
                    {t('guide.multiModeMid')}
                    <code className="mono text-foreground">AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1</code>
                    {t('guide.multiModeTail')}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {CLIENT_GUIDES.map((guide) => (
                  <div key={guide.source} className="rounded-xl border border-border bg-card p-3.5">
                    <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                        <ClientSourceIcon source={guide.source} className="size-3.5" />
                      </span>
                      <span>{guide.title}</span>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                      <GuideBody source={guide.source} />
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'commands' && (
            <div key="commands" className="animate-tab-in flex flex-col gap-3">
              {QUICK_COMMANDS.map((item) => (
                <div key={item.cmd} className="flex flex-col gap-1.5">
                  <div className="text-xs text-muted-foreground">{t(item.descKey)}</div>
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-1.5 pr-2 pl-3">
                    <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                      {item.cmd}
                    </code>
                    <CopyIconButton
                      text={item.cmd}
                      label={t('guide.cmd.copyAria', { cmd: item.cmd })}
                      variant="secondary"
                      size="icon-xs"
                      onCopied={(ok) =>
                        notify(ok ? t('guide.cmd.copiedToast') : t('guide.cmd.copyFailedToast'))
                      }
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          {tab === 'privacy' && (
            <div key="privacy" className="animate-tab-in flex flex-col gap-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-border bg-card p-3.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <span className="size-2 rounded-full bg-success" aria-hidden="true" />
                    <span>{t('guide.privacy.uploadTitle')}</span>
                  </div>
                  <ul className="mt-2.5 flex list-disc flex-col gap-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                    <li>{t('guide.privacy.upload1')}</li>
                    <li>{t('guide.privacy.upload2')}</li>
                    <li>{t('guide.privacy.upload3')}</li>
                    <li>{t('guide.privacy.upload4')}</li>
                    <li>{t('guide.privacy.upload5')}</li>
                  </ul>
                </div>

                <div className="rounded-xl border border-border bg-card p-3.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <span
                      className="size-2 rounded-full bg-muted-foreground/45"
                      aria-hidden="true"
                    />
                    <span>{t('guide.privacy.localTitle')}</span>
                  </div>
                  <ul className="mt-2.5 flex list-disc flex-col gap-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                    <li>{t('guide.privacy.local1')}</li>
                    <li>{t('guide.privacy.local2')}</li>
                    <li>{t('guide.privacy.local3')}</li>
                    <li>
                      {t('guide.privacy.local4Pre')}
                      <code className="mono text-foreground">turn-accounts.jsonl</code>
                      {t('guide.privacy.local4Mid')}
                      <code className="mono text-foreground">0600</code>
                    </li>
                  </ul>
                </div>
              </div>

              <div className="rounded-xl border border-border bg-muted/70 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                <strong className="text-foreground">{t('guide.privacy.estimateNote')}</strong>
                {t('guide.privacy.estimateBody')}
              </div>
            </div>
          )}
        </DialogBody>

        <DialogFooter>
          <Button type="button" variant="default" size="sm" onClick={onClose}>
            {t('guide.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
