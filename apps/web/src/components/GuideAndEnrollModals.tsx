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
    return `${hh}:${mm} 前有效`;
  }
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${mo}-${day} ${hh}:${mm} 前有效`;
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
          <DialogTitle>{memberName ? `为「${memberName}」连接设备` : '连接设备'}</DialogTitle>
          {email && <DialogDescription mono>{email}</DialogDescription>}
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4 overscroll-contain">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium text-muted-foreground">目标电脑系统</span>
            <Tabs value={osTab} onValueChange={(v) => setOsTab(v as OsKind)}>
              <TabsList aria-label="操作系统选择">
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
                  安装采集程序（已装可跳过）
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-2 pr-2 pl-3">
                <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                  {installCmd}
                </code>
                <CopyIconButton
                  text={installCmd}
                  label="复制安装命令"
                  variant="secondary"
                  size="icon-xs"
                  onCopied={(ok) => notify(ok ? '已复制安装命令' : '复制失败，请手动选中复制')}
                />
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <span className="tnum inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
                  2
                </span>
                <span className="text-sm font-medium text-foreground">
                  执行一次性绑定命令（{expiryHint ?? '10 分钟有效'}）
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-2 pr-2 pl-3">
                <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                  {enrollCmd}
                </code>
                <CopyIconButton
                  text={enrollCmd}
                  label="复制绑定命令"
                  variant="default"
                  size="icon-xs"
                  onCopied={(ok) => notify(ok ? '已复制绑定命令' : '复制失败，请手动选中复制')}
                />
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                单账号用户在终端按中文提示回车即可自动识别 T3 / CLI；多账号混用时请看下方提示。
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <span className="tnum inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">
                  3
                </span>
                <span className="text-sm font-medium text-foreground">
                  安装防串账插件并开启开机自启
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-2 pr-2 pl-3">
                <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                  {pluginCmd}
                </code>
                <CopyIconButton
                  text={pluginCmd}
                  label="复制插件与自启命令"
                  variant="secondary"
                  size="icon-xs"
                  onCopied={(ok) =>
                    notify(ok ? '已复制插件与自启命令' : '复制失败，请手动选中复制')
                  }
                />
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-border bg-muted/70 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
            {email ? (
              <>
                绑定后将自动按 <code className="mono text-foreground">{email}</code>{' '}
                过滤采集，自动排除个人未绑组账号与 GCP ToS 账号。
              </>
            ) : (
              <>
                绑定后将按成员账号过滤采集，自动排除个人未绑组账号与 GCP ToS
                账号（建议先在成员资料中补充 Google 邮箱）。
              </>
            )}
            若在 <strong className="text-foreground">T3 Code</strong> 或{' '}
            <strong className="text-foreground">Antigravity CLI</strong>{' '}
            中同时混用个人与家庭账号，请设置环境变量{' '}
            <code className="mono text-foreground">AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1</code>{' '}
            后重新登录一次；随时可运行{' '}
            <code className="mono text-foreground">agy-fairshare doctor</code> 验证全部 4
            个客户端状态。
          </div>
        </DialogBody>

        <DialogFooter>
          <Button type="button" variant="default" size="sm" onClick={onClose}>
            完成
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

const CLIENT_GUIDES: Array<{
  source: ClientApp;
  title: string;
  body: string;
  code1?: string;
  code2?: string;
}> = [
  {
    source: 'antigravity-app',
    title: 'Antigravity App',
    body: '安装防串账插件后自动追踪同窗切号归属；个人未绑组账号与 GCP ToS 账号用量自动跳过不上报。',
  },
  {
    source: 'antigravity-ide',
    title: 'Antigravity IDE',
    body: 'IDE 与 Desktop App 共用本地脑区目录；两款均安装时请务必运行防串账插件安装，且勿从 IDE 内置终端直接启动 Desktop App。',
    code1: '~/.gemini/antigravity/brain',
    code2: 'install-plugin',
  },
  {
    source: 'antigravity-cli',
    title: 'Antigravity CLI',
    body: '单账号按交互确认即可采集；多账号切换请开启文件凭证隔离并重登。',
    code1: 'enroll',
    code2: 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1',
  },
  {
    source: 't3-code',
    title: 'T3 Code',
    body: '同步采集本地会话用量与官方配额快照用于自动校准；多账号混用时同样依赖文件凭证隔离准确区分归属。',
  },
];

const QUICK_COMMANDS: Array<{ cmd: string; desc: string }> = [
  { cmd: 'agy-fairshare doctor', desc: '一键诊断 4 个客户端路径、防串账插件与账号绑定状态' },
  { cmd: 'agy-fairshare status', desc: '查看本机缓存的 5h / 7d 窗口余量与个人配额进度' },
  { cmd: 'agy-fairshare service status', desc: '检查开机自启后台守护服务的运行状态' },
  { cmd: 'agy-fairshare service logs -n 50', desc: '查看最近 50 行后台采集与上报日志' },
  {
    cmd: 'agy-fairshare backfill --since "2026-12-01T00:00:00+08:00" --dry-run',
    desc: '预览补采指定时间以来的历史用量（仅预演不上传）',
  },
  {
    cmd: 'agy-fairshare backfill --list',
    desc: '查看本机历史补报批次号（可用于 --rollback <id> 精准撤回）',
  },
  {
    cmd: 'agy-fairshare uninstall --purge',
    desc: '卸载后台守护服务并彻底清理本机 FairShare 配置与缓存',
  },
];

export function HelpGuideModal({ open, onClose, notify }: HelpGuideModalProps) {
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
          <DialogTitle>使用指南与命令速查</DialogTitle>
          <DialogDescription>
            涵盖 Antigravity 4 端设备接入要点、常用运维命令及隐私数据边界说明。
          </DialogDescription>
        </DialogHeader>

        <div className="shrink-0 border-b border-border px-5 py-2.5">
          <Tabs value={tab} onValueChange={(v) => setTab(v as HelpTab)}>
            <TabsList aria-label="使用指南分类">
              <TabsTrigger value="clients">4 端配置要点</TabsTrigger>
              <TabsTrigger value="commands">常用命令速查</TabsTrigger>
              <TabsTrigger value="privacy">隐私与数据边界</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <DialogBody ref={bodyRef} className="overscroll-contain">
          {tab === 'clients' && (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-border bg-card p-3.5">
                  <div className="text-sm font-semibold text-foreground">单账号模式（默认）</div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    无需设置任何环境变量；执行 <code className="mono text-foreground">enroll</code>{' '}
                    时按终端中文提示回车，即可使用展示名自动信任并绑定本机 CLI / T3 实例。
                  </p>
                </div>
                <div className="rounded-xl border border-border bg-card p-3.5">
                  <div className="text-sm font-semibold text-foreground">多账号混用模式</div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    App / IDE 同窗切号请运行{' '}
                    <code className="mono text-foreground">agy-fairshare install-plugin</code>
                    ；T3 Code 与 CLI 混用个人/家庭号时，请设{' '}
                    <code className="mono text-foreground">
                      AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
                    </code>{' '}
                    并重新登录一次以隔离凭证。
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
                      {guide.source === 'antigravity-ide' ? (
                        <>
                          IDE 与 Desktop App 共用{' '}
                          <code className="mono text-foreground">{guide.code1}</code>
                          。两款均安装时请务必运行{' '}
                          <code className="mono text-foreground">{guide.code2}</code>
                          ，且勿从 IDE 内置终端直接启动 Desktop App。
                        </>
                      ) : guide.source === 'antigravity-cli' ? (
                        <>
                          单账号按 <code className="mono text-foreground">{guide.code1}</code>{' '}
                          交互确认即可采集；多账号切换请开启{' '}
                          <code className="mono text-foreground">{guide.code2}</code> 并重登。
                        </>
                      ) : (
                        guide.body
                      )}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'commands' && (
            <div className="flex flex-col gap-3">
              {QUICK_COMMANDS.map((item) => (
                <div key={item.cmd} className="flex flex-col gap-1.5">
                  <div className="text-xs text-muted-foreground">{item.desc}</div>
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-border bg-muted py-1.5 pr-2 pl-3">
                    <code className="mono min-w-0 flex-1 overflow-x-auto text-xs text-foreground">
                      {item.cmd}
                    </code>
                    <CopyIconButton
                      text={item.cmd}
                      label={`复制命令 ${item.cmd}`}
                      variant="secondary"
                      size="icon-xs"
                      onCopied={(ok) => notify(ok ? '已复制命令' : '复制失败，请手动选中复制')}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}

          {tab === 'privacy' && (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-border bg-card p-3.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <span className="size-2 rounded-full bg-success" aria-hidden="true" />
                    <span>仅上传纯数字与标签</span>
                  </div>
                  <ul className="mt-2.5 flex list-disc flex-col gap-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                    <li>模型名称与客户端来源（App / IDE / CLI / T3）</li>
                    <li>Input / Cache Read / Cache Write / Output Token 计数</li>
                    <li>按参考 API 单价折算的估算金额与倍率计额金额</li>
                    <li>官方剩余配额百分比与窗口重置时间戳</li>
                    <li>设备备注名、系统类型与 CLI 版本号</li>
                  </ul>
                </div>

                <div className="rounded-xl border border-border bg-card p-3.5">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <span
                      className="size-2 rounded-full bg-muted-foreground/45"
                      aria-hidden="true"
                    />
                    <span>绝不离开本机</span>
                  </div>
                  <ul className="mt-2.5 flex list-disc flex-col gap-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                    <li>对话正文、Prompt、代码片段、文件路径与附件</li>
                    <li>Google OAuth Token、登录凭证与任何 API Key</li>
                    <li>未绑定家庭组的个人账号或 GCP ToS 账号用量</li>
                    <li>
                      本机防串账索引{' '}
                      <code className="mono text-foreground">turn-accounts.jsonl</code> 仅保存不可逆
                      SHA-256 哈希，文件权限锁定为{' '}
                      <code className="mono text-foreground">0600</code>
                    </li>
                  </ul>
                </div>
              </div>

              <div className="rounded-xl border border-border bg-muted/70 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                <strong className="text-foreground">估算口径说明：</strong>Google
                官方仅提供全池剩余百分比，看板中的满池基准与美元金额均为按参考单价与快照反推的分摊估算值，非官方账单。
              </div>
            </div>
          )}
        </DialogBody>

        <DialogFooter>
          <Button type="button" variant="default" size="sm" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
