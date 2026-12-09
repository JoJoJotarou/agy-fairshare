import type { I18nContextValue, MessageKey } from '@/i18n';
import type { ClientApp } from '@/types';

type TranslateFn = I18nContextValue['t'];

const CLIENT_APP_KEYS = {
  'antigravity-app': 'client.antigravityApp',
  'antigravity-ide': 'client.antigravityIde',
  'antigravity-cli': 'client.antigravityCli',
  't3-code': 'client.t3Code',
  'acp-other': 'client.other',
} as const satisfies Record<ClientApp, MessageKey>;

export function clientAppLabel(t: TranslateFn, app: string): string {
  const key = CLIENT_APP_KEYS[app as ClientApp];
  return key ? t(key) : app;
}

export function clientAppOptions(t: TranslateFn): Array<{ value: ClientApp; label: string }> {
  return (Object.keys(CLIENT_APP_KEYS) as ClientApp[]).map((value) => ({
    value,
    label: clientAppLabel(t, value),
  }));
}
