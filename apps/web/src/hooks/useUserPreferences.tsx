import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSWRConfig } from 'swr';
import { ApiError, hubApi } from '@/api';
import { type ThemeMode, useTheme } from '@/hooks/useTheme';
import { type Locale, useI18n } from '@/i18n';
import { isValidTimeZone, resolveEffectiveTimeZone, TIMEZONE_STORAGE_KEY } from '@/lib/timezone';
import type { GroupsListResponse, MeProfile, UserPreferences, UserPreferencesPatch } from '@/types';

const TIMEZONE_EVENT = 'fs-tz-change';

function readStoredTimeZone(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(TIMEZONE_STORAGE_KEY);
    return isValidTimeZone(raw) ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredTimeZone(tz: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (tz && isValidTimeZone(tz)) {
      window.localStorage.setItem(TIMEZONE_STORAGE_KEY, tz);
    } else {
      window.localStorage.removeItem(TIMEZONE_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export interface UpdatePreferencesResult {
  ok: boolean;
  error?: string;
}

export interface UserPreferencesContextValue {
  displayTimezone: string | null;
  effectiveTimezone: string;
  themeMode: ThemeMode;
  locale: Locale;
  savingPrefs: boolean;
  setDisplayTimezone: (tz: string | null) => void;
  hydrateFromServer: (prefs: UserPreferences | undefined, sessionKey?: string | null) => void;
  updatePreferences: (
    patch: UserPreferencesPatch,
    opts?: { syncServer?: boolean },
  ) => Promise<UpdatePreferencesResult>;
}

const UserPreferencesContext = createContext<UserPreferencesContextValue | null>(null);

export function UserPreferencesProvider({
  children,
  authed = false,
  onError,
}: {
  children: ReactNode;
  authed?: boolean;
  onError?: (msg: string) => void;
}) {
  const { mutate } = useSWRConfig();
  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const { locale, setLocale, t } = useI18n();

  const [displayTimezone, setDisplayTimezoneState] = useState<string | null>(readStoredTimeZone);
  const [pendingSaves, setPendingSaves] = useState(0);

  const hydratedSessionRef = useRef<string | null>(null);
  const authedRef = useRef(authed);
  authedRef.current = authed;
  const themeModeRef = useRef(themeMode);
  themeModeRef.current = themeMode;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  useEffect(() => {
    if (!authed) {
      hydratedSessionRef.current = null;
    }
  }, [authed]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onTzEvent = (e: Event) => {
      const next = (e as CustomEvent<string | null>).detail;
      setDisplayTimezoneState(next && isValidTimeZone(next) ? next : null);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === TIMEZONE_STORAGE_KEY) {
        setDisplayTimezoneState(readStoredTimeZone());
      }
    };
    window.addEventListener(TIMEZONE_EVENT, onTzEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(TIMEZONE_EVENT, onTzEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setDisplayTimezone = useCallback((nextTz: string | null) => {
    const clean = nextTz && isValidTimeZone(nextTz) ? nextTz : null;
    writeStoredTimeZone(clean);
    setDisplayTimezoneState(clean);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent<string | null>(TIMEZONE_EVENT, { detail: clean }));
    }
  }, []);

  const hydrateFromServer = useCallback(
    (prefs: UserPreferences | undefined, sessionKey?: string | null) => {
      const resolvedKey = sessionKey ?? '__authed__';
      if (hydratedSessionRef.current === resolvedKey) {
        return;
      }
      if (!prefs) return;
      hydratedSessionRef.current = resolvedKey;

      if (
        (prefs.locale === 'zh-CN' || prefs.locale === 'en') &&
        prefs.locale !== localeRef.current
      ) {
        setLocale(prefs.locale);
      }
      if (
        (prefs.theme === 'light' || prefs.theme === 'dark' || prefs.theme === 'system') &&
        prefs.theme !== themeModeRef.current
      ) {
        setThemeMode(prefs.theme);
      }
    },
    [setLocale, setThemeMode],
  );

  const updatePreferences = useCallback(
    async (
      patch: UserPreferencesPatch,
      opts?: { syncServer?: boolean },
    ): Promise<UpdatePreferencesResult> => {
      if (patch.locale === 'zh-CN' || patch.locale === 'en') {
        setLocale(patch.locale);
      }
      if (patch.theme === 'light' || patch.theme === 'dark' || patch.theme === 'system') {
        setThemeMode(patch.theme);
      }

      const shouldSync = authedRef.current && opts?.syncServer !== false;
      if (!shouldSync) {
        return { ok: true };
      }

      setPendingSaves((c) => c + 1);
      try {
        const updatedProfile = await hubApi.updateMyProfile({ preferences: patch });
        await Promise.all([
          mutate(
            (key) => Array.isArray(key) && key[0] === 'groups',
            (prev: GroupsListResponse | undefined) => {
              if (!prev) return prev;
              const nextPrefs: UserPreferences = updatedProfile.preferences ?? {
                locale:
                  patch.locale !== undefined ? patch.locale : (prev.me.preferences?.locale ?? null),
                theme:
                  patch.theme !== undefined ? patch.theme : (prev.me.preferences?.theme ?? null),
              };
              return {
                ...prev,
                me: {
                  ...prev.me,
                  preferences: nextPrefs,
                },
              };
            },
            { revalidate: false },
          ),
          mutate(
            (key) => Array.isArray(key) && key[0] === 'my-profile',
            (prev: MeProfile | undefined) => {
              if (!prev) return prev;
              return {
                ...prev,
                preferences: updatedProfile.preferences ?? prev.preferences,
              };
            },
            { revalidate: false },
          ),
        ]);
        return { ok: true };
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : t('profile.prefs.syncFailed');
        onError?.(msg);
        return { ok: false, error: msg };
      } finally {
        setPendingSaves((c) => Math.max(0, c - 1));
      }
    },
    [mutate, onError, setLocale, setThemeMode, t],
  );

  const effectiveTimezone = useMemo(
    () => resolveEffectiveTimeZone(displayTimezone),
    [displayTimezone],
  );

  const value = useMemo<UserPreferencesContextValue>(
    () => ({
      displayTimezone,
      effectiveTimezone,
      themeMode,
      locale,
      savingPrefs: pendingSaves > 0,
      setDisplayTimezone,
      hydrateFromServer,
      updatePreferences,
    }),
    [
      displayTimezone,
      effectiveTimezone,
      themeMode,
      locale,
      pendingSaves,
      setDisplayTimezone,
      hydrateFromServer,
      updatePreferences,
    ],
  );

  return (
    <UserPreferencesContext.Provider value={value}>{children}</UserPreferencesContext.Provider>
  );
}

export function useUserPreferences(): UserPreferencesContextValue {
  const ctx = useContext(UserPreferencesContext);
  if (!ctx) {
    throw new Error('useUserPreferences must be used within a UserPreferencesProvider');
  }
  return ctx;
}

export function useOptionalUserPreferences(): UserPreferencesContextValue | null {
  return useContext(UserPreferencesContext);
}
