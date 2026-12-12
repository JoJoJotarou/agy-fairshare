import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from 'react';
import { adminEn, adminZh } from './messages/admin';
import { commonEn, commonZh } from './messages/common';
import { dashboardEn, dashboardZh } from './messages/dashboard';
import { interpolate, type Locale, type MessageParams } from './types';

export { interpolate, type Locale, type MessageParams } from './types';

export const LANG_STORAGE_KEY = 'fs_lang';

export const zhMessages = {
  ...commonZh,
  ...dashboardZh,
  ...adminZh,
} as const;

export const enMessages: Record<keyof typeof zhMessages, string> = {
  ...commonEn,
  ...dashboardEn,
  ...adminEn,
};

export type MessageKey = keyof typeof zhMessages;

export function detectInitialLocale(stored?: string | null, navigatorLang?: string | null): Locale {
  if (stored === 'zh-CN' || stored === 'en') {
    return stored;
  }
  if (navigatorLang && navigatorLang.toLowerCase().startsWith('zh')) {
    return 'zh-CN';
  }
  return 'en';
}

export function translate(locale: Locale, key: MessageKey, params?: MessageParams): string {
  const dict = locale === 'en' ? enMessages : zhMessages;
  const template = dict[key] ?? zhMessages[key];
  return interpolate(template, params);
}

function readStoredLocale(): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(LANG_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function readNavigatorLanguage(): string | null {
  return typeof navigator !== 'undefined' ? navigator.language : null;
}

export interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  t: (key: MessageKey, params?: MessageParams) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({
  children,
  initialLocale,
}: {
  children: ReactNode;
  initialLocale?: Locale;
}) {
  const [locale, setLocaleState] = useState<Locale>(
    () => initialLocale ?? detectInitialLocale(readStoredLocale(), readNavigatorLanguage()),
  );

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
      document.title = translate(locale, 'app.pageTitle');
    }
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(LANG_STORAGE_KEY, locale);
      }
    } catch {
      // ignore storage errors in restricted environments
    }
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => (prev === 'zh-CN' ? 'en' : 'zh-CN'));
  }, []);

  const t = useCallback(
    (key: MessageKey, params?: MessageParams) => translate(locale, key, params),
    [locale],
  );

  return (
    <I18nContext.Provider value={{ locale, setLocale, toggleLocale, t }}>
      {children}
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return ctx;
}
