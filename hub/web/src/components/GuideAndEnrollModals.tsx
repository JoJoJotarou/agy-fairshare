import { useEffect, useRef, useState } from 'preact/hooks';
import { buildEnrollCommand, copyText } from '../utils';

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
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    }
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) setCopiedKey(null);
  }, [open]);

  if (!open) return null;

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

  async function handleCopy(key: string, text: string, okMsg: string) {
    const ok = await copyText(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1600);
    }
    notify(ok ? okMsg : '复制失败，请手动选中复制');
  }

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div
        class="modal-card modal-card-enroll"
        role="dialog"
        aria-modal="true"
        aria-labelledby="enroll-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="modal-head">
          <div>
            <h3 id="enroll-modal-title">
              {memberName ? `为「${memberName}」连接设备` : '连接设备'}
            </h3>
            {email && (
              <div class="modal-sub mono">{email}</div>
            )}
          </div>
          <button type="button" class="icon-btn" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>

        <div class="modal-body modal-body-scroll">
          <div class="enroll-os-row">
            <span class="enroll-os-label">目标电脑系统</span>
            <div class="seg-control" role="tablist" aria-label="操作系统选择">
              <button
                type="button"
                role="tab"
                aria-selected={osTab === 'unix'}
                class={`seg-btn${osTab === 'unix' ? ' is-active' : ''}`}
                onClick={() => setOsTab('unix')}
              >
                macOS / Linux
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={osTab === 'windows'}
                class={`seg-btn${osTab === 'windows' ? ' is-active' : ''}`}
                onClick={() => setOsTab('windows')}
              >
                Windows
              </button>
            </div>
          </div>

          <div class="enroll-steps">
            <div class="enroll-step">
              <div class="enroll-step-head">
                <span class="enroll-step-num tnum">1</span>
                <span class="enroll-step-title">安装采集程序（已装可跳过）</span>
              </div>
              <div class="code-box">
                <code class="mono">{installCmd}</code>
                <button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  onClick={() => handleCopy('step1', installCmd, '已复制安装命令')}
                >
                  {copiedKey === 'step1' ? '已复制' : '复制'}
                </button>
              </div>
            </div>

            <div class="enroll-step">
              <div class="enroll-step-head">
                <span class="enroll-step-num tnum">2</span>
                <span class="enroll-step-title">
                  执行一次性绑定命令（{expiryHint ?? '10 分钟有效'}）
                </span>
              </div>
              <div class="code-box">
                <code class="mono">{enrollCmd}</code>
                <button
                  type="button"
                  class="btn btn-primary btn-xs"
                  onClick={() => handleCopy('step2', enrollCmd, '已复制绑定命令')}
                >
                  {copiedKey === 'step2' ? '已复制' : '复制'}
                </button>
              </div>
              <p class="field-hint">
                单账号用户在终端按中文提示回车即可自动识别 T3 / CLI；多账号混用时请看下方提示。
              </p>
            </div>

            <div class="enroll-step">
              <div class="enroll-step-head">
                <span class="enroll-step-num tnum">3</span>
                <span class="enroll-step-title">安装防串账插件并开启开机自启</span>
              </div>
              <div class="code-box">
                <code class="mono">{pluginCmd}</code>
                <button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  onClick={() => handleCopy('step3', pluginCmd, '已复制插件与自启命令')}
                >
                  {copiedKey === 'step3' ? '已复制' : '复制'}
                </button>
              </div>
            </div>
          </div>

          <div class="info-banner">
            {email ? (
              <>
                绑定后将自动按 <code class="mono">{email}</code> 过滤采集，自动排除个人未绑组账号与 GCP ToS 账号。
              </>
            ) : (
              <>
                绑定后将按成员账号过滤采集，自动排除个人未绑组账号与 GCP ToS 账号（建议先在成员资料中补充 Google 邮箱）。
              </>
            )}
            若在 <strong>T3 Code</strong> 或 <strong>Antigravity CLI</strong> 中同时混用个人与家庭账号，请设置环境变量{' '}
            <code class="mono">AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1</code> 后重新登录一次；随时可运行{' '}
            <code class="mono">agy-fairshare doctor</code> 验证全部 4 个客户端状态。
          </div>

          <div class="modal-actions">
            <button type="button" class="btn btn-primary" onClick={onClose}>
              完成
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export interface HelpGuideModalProps {
  open: boolean;
  onClose: () => void;
  notify: (msg: string) => void;
}

type HelpTab = 'clients' | 'commands' | 'privacy';

const QUICK_COMMANDS: Array<{ cmd: string; desc: string }> = [
  { cmd: 'agy-fairshare doctor', desc: '一键诊断 4 个客户端路径、防串账插件与账号绑定状态' },
  { cmd: 'agy-fairshare status', desc: '查看本机缓存的 5h / 7d 窗口余量与个人配额进度' },
  { cmd: 'agy-fairshare service status', desc: '检查开机自启后台守护服务的运行状态' },
  { cmd: 'agy-fairshare service logs -n 50', desc: '查看最近 50 行后台采集与上报日志' },
  {
    cmd: 'agy-fairshare backfill --since "2026-12-01T00:00:00+08:00" --dry-run',
    desc: '预览补采指定时间以来的历史用量（仅预演不上传）',
  },
  { cmd: 'agy-fairshare backfill --list', desc: '查看本机历史补报批次号（可用于 --rollback <id> 精准撤回）' },
  { cmd: 'agy-fairshare uninstall --purge', desc: '卸载后台守护服务并彻底清理本机 FairShare 配置与缓存' },
];

export function HelpGuideModal({ open, onClose, notify }: HelpGuideModalProps) {
  const [tab, setTab] = useState<HelpTab>('clients');
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = 0;
    }
  }, [tab, open]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    }
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  async function handleCopyCmd(cmd: string) {
    const ok = await copyText(cmd);
    if (ok) {
      setCopiedCmd(cmd);
      window.setTimeout(() => setCopiedCmd((cur) => (cur === cmd ? null : cur)), 1600);
    }
    notify(ok ? '已复制命令' : '复制失败，请手动选中复制');
  }

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div
        class="modal-card modal-card-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-guide-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div class="modal-head">
          <h3 id="help-guide-title">使用指南与命令速查</h3>
          <button type="button" class="icon-btn" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>

        <div class="guide-tabs-wrap">
          <div class="segmented" role="tablist" aria-label="使用指南分类">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'clients'}
              class={`seg-btn${tab === 'clients' ? ' active' : ''}`}
              onClick={() => setTab('clients')}
            >
              4 端配置要点
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'commands'}
              class={`seg-btn${tab === 'commands' ? ' active' : ''}`}
              onClick={() => setTab('commands')}
            >
              常用命令速查
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'privacy'}
              class={`seg-btn${tab === 'privacy' ? ' active' : ''}`}
              onClick={() => setTab('privacy')}
            >
              隐私与数据边界
            </button>
          </div>
        </div>

        <div ref={bodyRef} class="modal-body modal-body-scroll">

          {tab === 'clients' && (
            <div class="guide-section">
              <div class="guide-mode-grid">
                <div class="guide-mode-card">
                  <div class="guide-mode-title">单账号模式（默认）</div>
                  <p class="guide-mode-desc">
                    无需设置任何环境变量；执行 <code class="mono">enroll</code> 时按终端中文提示回车，即可使用展示名自动信任并绑定本机 CLI / T3 实例。
                  </p>
                </div>
                <div class="guide-mode-card">
                  <div class="guide-mode-title">多账号混用模式</div>
                  <p class="guide-mode-desc">
                    App / IDE 同窗切号请运行 <code class="mono">agy-fairshare install-plugin</code>；T3 Code 与 CLI 混用个人/家庭号时，请设{' '}
                    <code class="mono">AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1</code> 并重新登录一次以隔离凭证。
                  </p>
                </div>
              </div>

              <div class="guide-clients-grid">
                <div class="guide-client-card">
                  <div class="guide-client-head">
                    <span class="guide-client-name">Antigravity App</span>
                    <span class="pill pill-muted mono">2.38.0</span>
                  </div>
                  <p class="guide-client-desc">
                    安装防串账插件后自动追踪同窗切号归属；个人未绑组账号与 GCP ToS 账号用量自动跳过不上报。
                  </p>
                </div>

                <div class="guide-client-card">
                  <div class="guide-client-head">
                    <span class="guide-client-name">Antigravity IDE</span>
                    <span class="pill pill-muted mono">2.10.0</span>
                  </div>
                  <p class="guide-client-desc">
                    IDE 2.10+ 与 Desktop App 共用 <code class="mono">~/.gemini/antigravity/brain</code>。两款均安装时请务必运行{' '}
                    <code class="mono">install-plugin</code>，且勿从 IDE 内置终端直接启动 Desktop App。
                  </p>
                </div>

                <div class="guide-client-card">
                  <div class="guide-client-head">
                    <span class="guide-client-name">Antigravity CLI</span>
                    <span class="pill pill-muted mono">1.5.26</span>
                  </div>
                  <p class="guide-client-desc">
                    单账号按 <code class="mono">enroll</code> 交互确认即可采集；多账号切换请开启{' '}
                    <code class="mono">AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1</code> 并重登。
                  </p>
                </div>

                <div class="guide-client-card">
                  <div class="guide-client-head">
                    <span class="guide-client-name">T3 Code</span>
                    <span class="pill pill-muted mono">0.1.14 Beta</span>
                  </div>
                  <p class="guide-client-desc">
                    同步采集本地会话用量与官方配额快照用于自动校准；多账号混用时同样依赖文件凭证隔离准确区分归属。
                  </p>
                </div>
              </div>
            </div>
          )}

          {tab === 'commands' && (
            <div class="guide-cmd-list">
              {QUICK_COMMANDS.map((item) => (
                <div class="guide-cmd-item" key={item.cmd}>
                  <div class="guide-cmd-desc">{item.desc}</div>
                  <div class="code-box">
                    <code class="mono">{item.cmd}</code>
                    <button
                      type="button"
                      class="btn btn-secondary btn-xs"
                      onClick={() => handleCopyCmd(item.cmd)}
                    >
                      {copiedCmd === item.cmd ? '已复制' : '复制'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {tab === 'privacy' && (
            <div class="guide-section">
              <div class="guide-privacy-grid">
                <div class="guide-privacy-card">
                  <div class="guide-privacy-head">
                    <span class="status-dot dot-ok" />
                    <span>仅上传纯数字与标签</span>
                  </div>
                  <ul class="guide-privacy-list">
                    <li>模型名称与客户端来源（App / IDE / CLI / T3）</li>
                    <li>Input / Cache Read / Cache Write / Output Token 计数</li>
                    <li>按公开单价折算的估算金额与倍率计额金额</li>
                    <li>官方剩余配额百分比与窗口重置时间戳</li>
                    <li>设备备注名、系统类型与 CLI 版本号</li>
                  </ul>
                </div>

                <div class="guide-privacy-card">
                  <div class="guide-privacy-head">
                    <span class="status-dot dot-muted" />
                    <span>绝不离开本机</span>
                  </div>
                  <ul class="guide-privacy-list">
                    <li>对话正文、Prompt、代码片段、文件路径与附件</li>
                    <li>Google OAuth Token、登录凭证与任何 API Key</li>
                    <li>未绑定家庭组的个人账号或 GCP ToS 账号用量</li>
                    <li>
                      本机防串账索引 <code class="mono">turn-accounts.jsonl</code> 仅保存不可逆 SHA-256 哈希，文件权限锁定为{' '}
                      <code class="mono">0600</code>
                    </li>
                  </ul>
                </div>
              </div>
            </div>
          )}

          <div class="modal-actions">
            <button type="button" class="btn btn-primary" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
