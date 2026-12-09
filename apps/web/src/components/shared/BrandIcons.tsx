import {
  AppWindow,
  Code2,
  Feather,
  Laptop,
  Layers,
  MessageSquare,
  Monitor,
  Send,
  Sparkles,
  Terminal,
  Webhook,
} from 'lucide-react';
import { useId } from 'react';
import { cn } from '@/lib/utils';
import type { ClientApp, DeviceOS, PoolId } from '@/types';

const GEMINI_PATH =
  'M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z';

const CLAUDE_PATH =
  'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z';

const OPENAI_PATH =
  'M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z';

const GEMINI_PALETTE = {
  blue: '#3186FF',
  green: '#08B962',
  red: '#F94543',
  yellow: '#FABC12',
} as const;

const CLAUDE_BRAND_COLOR = '#D97757';

function GeminiIcon({ mono = false, className }: { mono?: boolean; className?: string }) {
  const uid = useId();
  const g0 = `lobe-gemini-0-${uid}`;
  const g1 = `lobe-gemini-1-${uid}`;
  const g2 = `lobe-gemini-2-${uid}`;

  if (mono) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        fillRule="evenodd"
        aria-hidden="true"
        className={cn('size-4 shrink-0', className)}
      >
        <path d={GEMINI_PATH} />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={cn('size-4 shrink-0', className)}>
      <path d={GEMINI_PATH} fill={GEMINI_PALETTE.blue} />
      <path d={GEMINI_PATH} fill={`url(#${g0})`} />
      <path d={GEMINI_PATH} fill={`url(#${g1})`} />
      <path d={GEMINI_PATH} fill={`url(#${g2})`} />
      <defs>
        <linearGradient gradientUnits="userSpaceOnUse" id={g0} x1="7" x2="11" y1="15.5" y2="12">
          <stop stopColor={GEMINI_PALETTE.green} />
          <stop offset="1" stopColor={GEMINI_PALETTE.green} stopOpacity="0" />
        </linearGradient>
        <linearGradient gradientUnits="userSpaceOnUse" id={g1} x1="8" x2="11.5" y1="5.5" y2="11">
          <stop stopColor={GEMINI_PALETTE.red} />
          <stop offset="1" stopColor={GEMINI_PALETTE.red} stopOpacity="0" />
        </linearGradient>
        <linearGradient gradientUnits="userSpaceOnUse" id={g2} x1="3.5" x2="17.5" y1="13.5" y2="12">
          <stop stopColor={GEMINI_PALETTE.yellow} />
          <stop offset=".46" stopColor={GEMINI_PALETTE.yellow} stopOpacity="0" />
        </linearGradient>
      </defs>
    </svg>
  );
}

function ClaudeIcon({ mono = false, className }: { mono?: boolean; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill={mono ? 'currentColor' : CLAUDE_BRAND_COLOR}
      fillRule="nonzero"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <path d={CLAUDE_PATH} />
    </svg>
  );
}

function OpenAIIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <path d={OPENAI_PATH} />
    </svg>
  );
}

export function ModelBrandIcon({
  modelId,
  mono = false,
  className,
}: {
  modelId: string;
  mono?: boolean;
  className?: string;
}) {
  if (/gemini/i.test(modelId)) {
    return <GeminiIcon mono={mono} className={className} />;
  }
  if (/claude/i.test(modelId)) {
    return <ClaudeIcon mono={mono} className={className} />;
  }
  if (/^(gpt|o[134]|codex|openai)/i.test(modelId)) {
    return <OpenAIIcon className={className} />;
  }
  return (
    <Sparkles
      className={cn('size-4 shrink-0 text-muted-foreground', className)}
      aria-hidden="true"
    />
  );
}

export function PoolBrandIcon({
  poolId,
  mono = false,
  className,
}: {
  poolId: PoolId;
  mono?: boolean;
  className?: string;
}) {
  if (poolId === 'gemini') {
    return <GeminiIcon mono={mono} className={className} />;
  }
  return <ClaudeIcon mono={mono} className={className} />;
}

export function ClientSourceIcon({
  source,
  className,
}: {
  source: ClientApp | string;
  className?: string;
}) {
  const iconClass = cn('size-4 shrink-0', className);
  switch (source) {
    case 'antigravity-app':
      return <AppWindow className={iconClass} aria-hidden="true" />;
    case 'antigravity-ide':
      return <Code2 className={iconClass} aria-hidden="true" />;
    case 'antigravity-cli':
      return <Terminal className={iconClass} aria-hidden="true" />;
    case 't3-code':
      return <Layers className={iconClass} aria-hidden="true" />;
    default:
      return <Monitor className={iconClass} aria-hidden="true" />;
  }
}

export function OsPlatformIcon({ os, className }: { os: DeviceOS | string; className?: string }) {
  const normalized = os.toLowerCase();
  if (normalized === 'macos' || normalized === 'darwin') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className={cn('size-4 shrink-0', className)}
      >
        <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z" />
      </svg>
    );
  }
  if (normalized === 'windows' || normalized === 'win32') {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className={cn('size-4 shrink-0', className)}
      >
        <path d="M3 4.455L10.35 3.45v7.105H3V4.455zm8.25-1.125L21 2v8.555h-9.75V3.33zM3 11.455h7.35v7.105L3 17.555v-6.1zm8.25 0H21V20l-9.75-1.33v-7.215z" />
      </svg>
    );
  }
  if (normalized === 'linux') {
    return <Terminal className={cn('size-4 shrink-0', className)} aria-hidden="true" />;
  }
  return <Laptop className={cn('size-4 shrink-0', className)} aria-hidden="true" />;
}

export type NotifierChannelKind = 'wecom' | 'feishu' | 'telegram' | 'generic_webhook';

export function ChannelBrandIcon({
  channel,
  className,
}: {
  channel: NotifierChannelKind;
  className?: string;
}) {
  switch (channel) {
    case 'wecom':
      return (
        <MessageSquare
          className={cn('size-4 shrink-0 text-success', className)}
          aria-hidden="true"
        />
      );
    case 'feishu':
      return <Feather className={cn('size-4 shrink-0 text-tail', className)} aria-hidden="true" />;
    case 'telegram':
      return (
        <Send className={cn('size-4 shrink-0 text-foreground', className)} aria-hidden="true" />
      );
    case 'generic_webhook':
      return (
        <Webhook
          className={cn('size-4 shrink-0 text-muted-foreground', className)}
          aria-hidden="true"
        />
      );
  }
}

const GITHUB_PATH =
  'M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12';

export function GitHubIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <path d={GITHUB_PATH} />
    </svg>
  );
}
