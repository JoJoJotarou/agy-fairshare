import { Contact, Link2, Lock, Pencil, Trash2, X } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useId, useMemo, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { InsetHeaderActions } from '@/components/InsetHeader';
import { formatSharePct } from '@/components/overview/overviewHelpers';
import {
  ActionIconButton,
  ConfirmDialog,
  CopyIconButton,
  DialogBody,
  EmptyStateCard,
  UserAvatar,
} from '@/components/shared/AppPrimitives';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';
import type { PersonEmailRecord, PersonMembershipSummary, PersonRecord } from '@/types';
import { EMAIL_RE } from '@/utils';

export interface PeopleViewProps {
  persons: PersonRecord[];
  loading?: boolean;
  onRefresh: () => Promise<void>;
  notify: (msg: string) => void;
}

function parseEmailTokens(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function PeopleView({ persons, loading = false, onRefresh, notify }: PeopleViewProps) {
  const { t } = useI18n();

  // Create person dialog
  const [showCreate, setShowCreate] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createEmails, setCreateEmails] = useState<string[]>([]);
  const [createEmailInput, setCreateEmailInput] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);

  // Edit person dialog
  const [editing, setEditing] = useState<PersonRecord | null>(null);
  const [editName, setEditName] = useState('');
  const [editAddedEmails, setEditAddedEmails] = useState<string[]>([]);
  const [editRemovedEmails, setEditRemovedEmails] = useState<string[]>([]);
  const [editEmailInput, setEditEmailInput] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);

  // Global login link dialog
  const [linkModal, setLinkModal] = useState<{
    person: PersonRecord;
    url: string | null;
  } | null>(null);
  const [linkBusy, setLinkBusy] = useState(false);

  // Delete person dialog
  const [deleting, setDeleting] = useState<PersonRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  const createNameId = useId();
  const createEmailId = useId();
  const editNameId = useId();
  const editEmailId = useId();

  const summaryStats = useMemo(() => {
    let totalEmails = 0;
    let freeEmails = 0;
    for (const p of persons) {
      totalEmails += p.emails.length;
      for (const e of p.emails) {
        if (!e.active_group_id) freeEmails += 1;
      }
    }
    return { totalPeople: persons.length, totalEmails, freeEmails };
  }, [persons]);

  function openCreateModal() {
    setCreateName('');
    setCreateEmails([]);
    setCreateEmailInput('');
    setCreateErr(null);
    setShowCreate(true);
  }

  function addEmailsToCreateDraft(): { ok: true; next: string[] } | { ok: false } {
    const tokens = parseEmailTokens(createEmailInput);
    if (tokens.length === 0) return { ok: true, next: createEmails };
    const next = [...createEmails];
    for (const em of tokens) {
      if (!EMAIL_RE.test(em)) {
        setCreateErr(t('people.createErrEmail', { email: em }));
        return { ok: false };
      }
      if (next.includes(em)) {
        setCreateErr(t('people.createErrDupEmail', { email: em }));
        return { ok: false };
      }
      next.push(em);
    }
    setCreateEmails(next);
    setCreateEmailInput('');
    setCreateErr(null);
    return { ok: true, next };
  }

  function handleCreateEmailKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addEmailsToCreateDraft();
    }
  }

  async function handleCreateSubmit(e: FormEvent) {
    e.preventDefault();
    const cleanName = createName.trim();
    if (!cleanName) {
      setCreateErr(t('people.createErrName'));
      return;
    }
    const emailRes = addEmailsToCreateDraft();
    if (!emailRes.ok) return;

    setCreateBusy(true);
    setCreateErr(null);
    try {
      const res = await hubApi.createPerson({
        display_name: cleanName,
        ...(emailRes.next.length > 0 ? { emails: emailRes.next } : {}),
        issue_web_link: true,
      });
      setShowCreate(false);
      await onRefresh();
      notify(t('people.createdToast', { name: res.person.display_name }));
      if (res.web_login_url) {
        setLinkModal({ person: res.person, url: res.web_login_url });
      }
    } catch (err) {
      setCreateErr(err instanceof ApiError ? err.message : t('people.createFailed'));
    } finally {
      setCreateBusy(false);
    }
  }

  function openEditModal(person: PersonRecord) {
    setEditing(person);
    setEditName(person.display_name);
    setEditAddedEmails([]);
    setEditRemovedEmails([]);
    setEditEmailInput('');
    setEditErr(null);
  }

  const editCurrentEmails = useMemo(() => {
    if (!editing) return [];
    const removedSet = new Set(editRemovedEmails);
    const existingKept = editing.emails.filter((e) => !removedSet.has(e.email));
    const addedRecords: PersonEmailRecord[] = editAddedEmails.map((email) => ({
      email,
      active_group_id: null,
      active_group_name: null,
      active_user_id: null,
      active_member_status: null,
    }));
    return [...existingKept, ...addedRecords];
  }, [editing, editRemovedEmails, editAddedEmails]);

  function addEmailsToEditDraft():
    | { ok: true; nextAdded: string[]; nextRemoved: string[] }
    | { ok: false } {
    if (!editing) return { ok: false };
    const tokens = parseEmailTokens(editEmailInput);
    if (tokens.length === 0) {
      return { ok: true, nextAdded: editAddedEmails, nextRemoved: editRemovedEmails };
    }
    const existingEmailSet = new Set(editing.emails.map((e) => e.email));
    const currentVisibleSet = new Set(editCurrentEmails.map((e) => e.email));
    const nextAdded = [...editAddedEmails];
    const nextRemoved = [...editRemovedEmails];

    for (const em of tokens) {
      if (!EMAIL_RE.test(em)) {
        setEditErr(t('people.createErrEmail', { email: em }));
        return { ok: false };
      }
      if (currentVisibleSet.has(em)) {
        setEditErr(t('people.createErrDupEmail', { email: em }));
        return { ok: false };
      }
      if (existingEmailSet.has(em)) {
        // Undo pending removal of an existing email
        const idx = nextRemoved.indexOf(em);
        if (idx >= 0) nextRemoved.splice(idx, 1);
      } else {
        nextAdded.push(em);
      }
      currentVisibleSet.add(em);
    }

    setEditAddedEmails(nextAdded);
    setEditRemovedEmails(nextRemoved);
    setEditEmailInput('');
    setEditErr(null);
    return { ok: true, nextAdded, nextRemoved };
  }

  function handleEditEmailKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addEmailsToEditDraft();
    }
  }

  function removeEmailFromEditDraft(email: string) {
    if (!editing) return;
    if (editAddedEmails.includes(email)) {
      setEditAddedEmails((prev) => prev.filter((item) => item !== email));
    } else if (editing.emails.some((e) => e.email === email && !e.active_group_id)) {
      setEditRemovedEmails((prev) => (prev.includes(email) ? prev : [...prev, email]));
    }
    setEditErr(null);
  }

  const hasEditChanges = Boolean(
    editing &&
    (editName.trim() !== editing.display_name.trim() ||
      editAddedEmails.length > 0 ||
      editRemovedEmails.length > 0 ||
      editEmailInput.trim().length > 0),
  );

  async function handleEditSubmit(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    const cleanName = editName.trim();
    if (!cleanName) {
      setEditErr(t('people.createErrName'));
      return;
    }
    const emailRes = addEmailsToEditDraft();
    if (!emailRes.ok) return;

    const payload: {
      display_name?: string;
      add_emails?: string[];
      remove_emails?: string[];
    } = {};
    if (cleanName !== editing.display_name.trim()) {
      payload.display_name = cleanName;
    }
    if (emailRes.nextAdded.length > 0) {
      payload.add_emails = emailRes.nextAdded;
    }
    if (emailRes.nextRemoved.length > 0) {
      payload.remove_emails = emailRes.nextRemoved;
    }

    if (
      payload.display_name === undefined &&
      payload.add_emails === undefined &&
      payload.remove_emails === undefined
    ) {
      setEditing(null);
      return;
    }

    setEditBusy(true);
    setEditErr(null);
    try {
      const res = await hubApi.updatePerson(editing.person_id, payload);
      setEditing(null);
      await onRefresh();
      notify(t('people.updatedToast', { name: res.person.display_name }));
    } catch (err) {
      setEditErr(err instanceof ApiError ? err.message : t('people.editFailed'));
    } finally {
      setEditBusy(false);
    }
  }

  async function openLinkModal(person: PersonRecord) {
    setLinkModal({ person, url: null });
    if (!person.has_web_link) {
      await handleRotatePersonLink(person);
    }
  }

  async function handleRotatePersonLink(person: PersonRecord) {
    setLinkBusy(true);
    try {
      const res = await hubApi.updatePerson(person.person_id, { rotate_web_token: true });
      setLinkModal({ person: res.person, url: res.web_login_url ?? null });
      notify(t('people.linkRotatedToast'));
      await onRefresh();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('people.linkRotateFailed'));
    } finally {
      setLinkBusy(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleting) return;
    const target = deleting;
    setDeleteBusy(true);
    try {
      await hubApi.deletePerson(target.person_id);
      setDeleting(null);
      await onRefresh();
      notify(t('people.deletedToast', { name: target.display_name }));
    } catch (err) {
      notify(err instanceof ApiError ? err.message : t('people.deleteFailed'));
      setDeleting(null);
    } finally {
      setDeleteBusy(false);
    }
  }

  function renderEmailPills(emails: PersonEmailRecord[]) {
    if (emails.length === 0) {
      return <span className="text-xs text-muted-foreground">{t('people.noEmails')}</span>;
    }
    return (
      <div className="flex flex-wrap gap-1.5">
        {emails.map((e) => (
          <span
            key={e.email}
            className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-secondary/70 px-2 py-1 text-xs"
          >
            <span className="mono truncate text-foreground/90">{e.email}</span>
            {e.active_group_id ? (
              <Badge variant="info" size="xs" className="shrink-0">
                {e.active_group_name || e.active_group_id}
              </Badge>
            ) : (
              <Badge variant="success" size="xs" className="shrink-0">
                {t('people.emailFree')}
              </Badge>
            )}
          </span>
        ))}
      </div>
    );
  }

  function renderMembershipPills(memberships: PersonMembershipSummary[]) {
    if (memberships.length === 0) {
      return <span className="text-xs text-muted-foreground">{t('people.noGroups')}</span>;
    }
    return (
      <div className="flex flex-wrap gap-1.5">
        {memberships.map((m) => {
          const isArchived = m.group_status === 'archived';
          const isPaused = !isArchived && m.status === 'paused';
          return (
            <Badge
              key={`${m.group_id}:${m.user_id}`}
              variant={isArchived || isPaused ? 'muted' : 'secondary'}
              size="xs"
              tnum={!isArchived && !isPaused}
            >
              {isArchived
                ? `${m.group_name} · ${t('people.groupArchived')}`
                : isPaused
                  ? `${m.group_name} · ${t('people.memberPaused')}`
                  : `${m.group_name} · ${formatSharePct(m.share_pct)}`}
            </Badge>
          );
        })}
      </div>
    );
  }

  function renderPersonActions(p: PersonRecord) {
    if (p.is_operator) {
      return (
        <div className="inline-flex items-center justify-end gap-1.5">
          <span className="text-xs text-muted-foreground">{t('people.operatorAuthNote')}</span>
          <ActionIconButton label={t('people.editAria')} onClick={() => openEditModal(p)}>
            <Pencil className="size-3.5" />
          </ActionIconButton>
        </div>
      );
    }

    const hasMemberships = p.memberships.length > 0;
    return (
      <div className="inline-flex items-center justify-end gap-1">
        <ActionIconButton
          label={p.has_web_link ? t('people.rotateLinkAria') : t('people.issueLinkAria')}
          onClick={() => void openLinkModal(p)}
        >
          <Link2 className="size-3.5" />
        </ActionIconButton>
        <ActionIconButton label={t('people.editAria')} onClick={() => openEditModal(p)}>
          <Pencil className="size-3.5" />
        </ActionIconButton>
        <ActionIconButton
          label={hasMemberships ? t('people.deleteDisabledHint') : t('people.deleteAria')}
          destructive
          disabled={hasMemberships}
          onClick={() => setDeleting(p)}
        >
          <Trash2 className="size-3.5" />
        </ActionIconButton>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <InsetHeaderActions>
        <Button type="button" size="sm" onClick={openCreateModal}>
          {t('people.add')}
        </Button>
      </InsetHeaderActions>

      {/* Summary strip */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm leading-relaxed text-muted-foreground">{t('people.desc')}</p>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Badge variant="muted" tnum>
              {t('people.summaryPeople', { count: summaryStats.totalPeople })}
            </Badge>
            <Badge variant="muted" tnum>
              {t('people.summaryEmails', {
                total: summaryStats.totalEmails,
                free: summaryStats.freeEmails,
              })}
            </Badge>
          </div>
        </div>
      </div>

      {loading && persons.length === 0 ? (
        <div className="flex flex-col gap-4" aria-busy="true" aria-label={t('people.loadingAria')}>
          <div className="h-56 rounded-2xl bg-card" />
        </div>
      ) : persons.length === 0 ? (
        <EmptyStateCard
          icon={<Contact className="size-5" aria-hidden="true" />}
          title={t('people.emptyTitle')}
          description={t('people.emptyDesc')}
          action={
            <Button type="button" size="sm" onClick={openCreateModal}>
              {t('people.add')}
            </Button>
          }
        />
      ) : (
        <>
          {/* Desktop Borderless Table */}
          <div className="hidden rounded-2xl bg-card p-5 md:block">
            <div
              tabIndex={0}
              role="region"
              aria-label={t('people.tableAria')}
              className="overflow-x-auto rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <table className="w-full min-w-170 border-collapse text-left text-sm">
                <thead>
                  <tr className="text-xs font-medium text-muted-foreground">
                    <th className="px-3 py-2 font-medium">{t('people.colPerson')}</th>
                    <th className="px-3 py-2 font-medium">{t('people.colEmails')}</th>
                    <th className="px-3 py-2 font-medium">{t('people.colGroups')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('people.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {persons.map((p) => (
                    <tr key={p.person_id} className="transition-colors hover:bg-secondary/65">
                      <td className="px-3 py-3 align-top font-semibold text-foreground first:rounded-l-xl">
                        <div className="flex items-center gap-2.5">
                          <UserAvatar
                            name={p.display_name}
                            size="sm"
                            isAdmin={p.is_operator}
                            showAdminBadge={p.is_operator}
                          />
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate">{p.display_name}</span>
                            {p.is_operator && (
                              <Badge variant="secondary" size="xs" className="shrink-0">
                                {t('people.operatorBadge')}
                              </Badge>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="max-w-88 px-3 py-3 align-top">{renderEmailPills(p.emails)}</td>
                      <td className="max-w-72 px-3 py-3 align-top">
                        {renderMembershipPills(p.memberships)}
                      </td>
                      <td className="px-3 py-3 text-right align-top last:rounded-r-xl">
                        {renderPersonActions(p)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile Card List */}
          <div className="flex flex-col gap-3 md:hidden">
            {persons.map((p) => (
              <section key={p.person_id} className="flex flex-col gap-3 rounded-2xl bg-card p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <UserAvatar
                      name={p.display_name}
                      size="sm"
                      isAdmin={p.is_operator}
                      showAdminBadge={p.is_operator}
                    />
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-foreground">
                        {p.display_name}
                      </span>
                      {p.is_operator && (
                        <Badge variant="secondary" size="xs" className="shrink-0">
                          {t('people.operatorBadge')}
                        </Badge>
                      )}
                    </div>
                  </div>
                  <div className="shrink-0">{renderPersonActions(p)}</div>
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('people.colEmails')}
                  </span>
                  {renderEmailPills(p.emails)}
                </div>

                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('people.colGroups')}
                  </span>
                  {renderMembershipPills(p.memberships)}
                </div>
              </section>
            ))}
          </div>
        </>
      )}

      {/* Create Person Dialog */}
      <Dialog
        open={showCreate}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !createBusy) setShowCreate(false);
        }}
      >
        <DialogContent className="sm:max-w-120">
          <DialogHeader>
            <DialogTitle>{t('people.createTitle')}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={handleCreateSubmit}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <DialogBody className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={createNameId}
                  className="w-fit text-xs font-medium text-muted-foreground"
                >
                  {t('people.nameLabel')}
                </label>
                <Input
                  id={createNameId}
                  type="text"
                  value={createName}
                  onChange={(e) => {
                    setCreateName(e.target.value);
                    if (createErr) setCreateErr(null);
                  }}
                  placeholder={t('people.namePlaceholder')}
                  maxLength={32}
                  autoFocus
                />
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t('people.nameSyncHint')}
                </p>
              </div>

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={createEmailId}
                  className="w-fit text-xs font-medium text-muted-foreground"
                >
                  {t('people.emailsLabel')}
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id={createEmailId}
                    type="text"
                    inputMode="email"
                    value={createEmailInput}
                    onChange={(e) => {
                      setCreateEmailInput(e.target.value);
                      if (createErr) setCreateErr(null);
                    }}
                    onKeyDown={handleCreateEmailKeyDown}
                    placeholder={t('people.emailInputPlaceholder')}
                    className="min-w-0 flex-1"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={createBusy || createEmailInput.trim().length === 0}
                    onClick={() => {
                      addEmailsToCreateDraft();
                    }}
                  >
                    {t('people.emailAddBtn')}
                  </Button>
                </div>

                {createEmails.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {createEmails.map((em) => (
                      <span
                        key={em}
                        className="inline-flex items-center gap-1 rounded-lg bg-secondary/75 py-1 pr-1 pl-2.5 text-xs"
                      >
                        <span className="mono text-foreground">{em}</span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t('people.emailRemoveAria', { email: em })}
                          onClick={() =>
                            setCreateEmails((prev) => prev.filter((item) => item !== em))
                          }
                        >
                          <X className="size-3" />
                        </Button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {createErr && (
                <div
                  role="alert"
                  className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15"
                >
                  {createErr}
                </div>
              )}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={createBusy}
                onClick={() => setShowCreate(false)}
              >
                {t('action.cancel')}
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={createBusy || createName.trim().length === 0}
              >
                {createBusy ? t('people.createBusy') : t('people.createSubmit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Edit Person Dialog */}
      <Dialog
        open={Boolean(editing)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !editBusy) setEditing(null);
        }}
      >
        <DialogContent className="sm:max-w-120">
          <DialogHeader>
            <DialogTitle>{t('people.editTitle')}</DialogTitle>
          </DialogHeader>
          <form
            onSubmit={handleEditSubmit}
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            <DialogBody className="flex flex-col gap-4">
              {editing?.is_operator && (
                <div className="rounded-xl bg-muted/60 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                  {t('people.editOperatorHint')}
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={editNameId}
                  className="w-fit text-xs font-medium text-muted-foreground"
                >
                  {t('people.nameLabel')}
                </label>
                <Input
                  id={editNameId}
                  type="text"
                  value={editName}
                  onChange={(e) => {
                    setEditName(e.target.value);
                    if (editErr) setEditErr(null);
                  }}
                  maxLength={32}
                  autoFocus
                />
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t('people.nameSyncHint')}
                </p>
              </div>

              <div className="flex flex-col gap-2">
                <label
                  htmlFor={editEmailId}
                  className="w-fit text-xs font-medium text-muted-foreground"
                >
                  {t('people.colEmails')}
                </label>

                {editCurrentEmails.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    {editCurrentEmails.map((item) => {
                      const isBound = Boolean(item.active_group_id);
                      const groupLabel = item.active_group_name || item.active_group_id || '';
                      return (
                        <div
                          key={item.email}
                          className="flex items-center justify-between gap-2 rounded-xl bg-secondary/65 px-3 py-2 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <span className="mono truncate text-foreground">{item.email}</span>
                            {isBound ? (
                              <Badge variant="info" size="xs" className="shrink-0">
                                {groupLabel}
                              </Badge>
                            ) : (
                              <Badge variant="success" size="xs" className="shrink-0">
                                {t('people.emailFree')}
                              </Badge>
                            )}
                          </div>
                          {isBound ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span
                                    tabIndex={0}
                                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground"
                                    aria-label={t('people.emailBoundLockHint', {
                                      group: groupLabel,
                                    })}
                                  >
                                    <Lock className="size-3.5" aria-hidden="true" />
                                  </span>
                                }
                              />
                              <TooltipContent className="max-w-60">
                                {t('people.emailBoundLockHint', { group: groupLabel })}
                              </TooltipContent>
                            </Tooltip>
                          ) : (
                            <ActionIconButton
                              label={t('people.emailRemoveAria', { email: item.email })}
                              size="icon-xs"
                              destructive
                              onClick={() => removeEmailFromEditDraft(item.email)}
                            >
                              <X className="size-3" />
                            </ActionIconButton>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('people.noEmails')}</p>
                )}

                <div className="flex items-center gap-2 pt-1">
                  <Input
                    id={editEmailId}
                    type="text"
                    inputMode="email"
                    value={editEmailInput}
                    onChange={(e) => {
                      setEditEmailInput(e.target.value);
                      if (editErr) setEditErr(null);
                    }}
                    onKeyDown={handleEditEmailKeyDown}
                    placeholder={t('people.emailInputPlaceholder')}
                    className="min-w-0 flex-1"
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={editBusy || editEmailInput.trim().length === 0}
                    onClick={() => {
                      addEmailsToEditDraft();
                    }}
                  >
                    {t('people.emailAddBtn')}
                  </Button>
                </div>
              </div>

              {editErr && (
                <div
                  role="alert"
                  className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15"
                >
                  {editErr}
                </div>
              )}
            </DialogBody>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={editBusy}
                onClick={() => setEditing(null)}
              >
                {t('action.cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={editBusy || !hasEditChanges}>
                {editBusy ? t('people.editSaving') : t('people.editSave')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Global Login Link Dialog */}
      <Dialog
        open={Boolean(linkModal)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !linkBusy) setLinkModal(null);
        }}
      >
        <DialogContent className="sm:max-w-130">
          <DialogHeader>
            <DialogTitle>
              {t('people.linkTitle', { name: linkModal?.person.display_name ?? '' })}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-4">
            <p className="text-sm leading-relaxed text-muted-foreground">{t('people.linkDesc')}</p>

            {linkModal?.url ? (
              <>
                <div className="flex items-center justify-between gap-2 rounded-xl bg-muted py-2 pr-2 pl-3">
                  <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                    {linkModal.url}
                  </code>
                  <CopyIconButton
                    text={linkModal.url}
                    label={t('people.linkCopyAria')}
                    variant="secondary"
                    size="icon-xs"
                    onCopied={(ok) =>
                      notify(ok ? t('people.linkCopiedToast') : t('members.copyFailedToast'))
                    }
                  />
                </div>
                <div className="rounded-xl bg-muted/60 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
                  {t('people.linkOneTimeNote')}
                </div>
              </>
            ) : (
              <div className="rounded-xl bg-muted/70 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                {t('people.linkResetPrompt')}
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={linkBusy}
              onClick={() => linkModal && void handleRotatePersonLink(linkModal.person)}
            >
              {linkBusy
                ? t('action.processing')
                : linkModal?.person.has_web_link
                  ? t('people.linkResetBtn')
                  : t('people.linkIssueBtn')}
            </Button>
            <Button type="button" size="sm" onClick={() => setLinkModal(null)}>
              {t('members.done')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleting)}
        title={t('people.deleteConfirmTitle', { name: deleting?.display_name ?? '' })}
        description={t('people.deleteConfirmDesc')}
        confirmLabel={t('people.deleteConfirmBtn')}
        danger
        busy={deleteBusy}
        onConfirm={handleConfirmDelete}
        onCancel={() => setDeleting(null)}
      />
    </div>
  );
}
