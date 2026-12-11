import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'light' | 'dark' | 'system';

const STORAGE_KEY = 'fs-theme';
const THEME_EVENT = 'fs-theme-change';

function readStoredMode(): ThemeMode {
  if (typeof window === 'undefined') return 'system';
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') return raw;
  } catch {
    // ignore storage errors
  }
  return 'system';
}

function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function resolveDark(mode: ThemeMode): boolean {
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return getSystemPrefersDark();
}

function applyThemeToDocument(isDark: boolean, suppressTransitions: boolean) {
  if (typeof document === 'undefined') return;
  let styleEl: HTMLStyleElement | null = null;
  if (suppressTransitions) {
    styleEl = document.createElement('style');
    styleEl.textContent =
      '*:not([data-slot="tabs-indicator"]),*:not([data-slot="tabs-indicator"])::before,*:not([data-slot="tabs-indicator"])::after{transition:none!important}';
    document.head.appendChild(styleEl);
  }

  document.documentElement.classList.toggle('dark', isDark);
  document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';

  if (styleEl) {
    // Force style flush so transition suppression applies before the paint
    void document.body.offsetHeight;
    const node = styleEl;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        node.remove();
      });
    });
  }
}

export function useTheme() {
  const [mode, setModeState] = useState<ThemeMode>(readStoredMode);
  const [systemDark, setSystemDark] = useState<boolean>(getSystemPrefersDark);

  const resolvedTheme: 'light' | 'dark' =
    mode === 'dark' || (mode === 'system' && systemDark) ? 'dark' : 'light';

  useEffect(() => {
    applyThemeToDocument(resolveDark(readStoredMode()), false);
  }, []);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onMediaChange = (e: MediaQueryListEvent) => {
      setSystemDark(e.matches);
      if (readStoredMode() === 'system') {
        applyThemeToDocument(e.matches, true);
      }
    };
    const onThemeEvent = (e: Event) => {
      const next = (e as CustomEvent<ThemeMode>).detail;
      if (next === 'light' || next === 'dark' || next === 'system') {
        setModeState(next);
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        const next = readStoredMode();
        setModeState(next);
        applyThemeToDocument(resolveDark(next), true);
      }
    };

    mq.addEventListener('change', onMediaChange);
    window.addEventListener(THEME_EVENT, onThemeEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      mq.removeEventListener('change', onMediaChange);
      window.removeEventListener(THEME_EVENT, onThemeEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setMode = useCallback((next: ThemeMode) => {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
    setModeState(next);
    applyThemeToDocument(resolveDark(next), true);
    window.dispatchEvent(new CustomEvent<ThemeMode>(THEME_EVENT, { detail: next }));
  }, []);

  return {
    mode,
    resolvedTheme,
    setMode,
  };
}
