import { type FormEvent, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { BrandMark } from '@/components/InsetHeader';
import { ThemeSwitcher } from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useI18n } from '@/i18n';

export interface LoginScreenProps {
  initialError: string | null;
  onLoginSuccess: () => Promise<void>;
  onOpenHelp: () => void;
}

export function LoginScreen({ initialError, onLoginSuccess, onOpenHelp }: LoginScreenProps) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const { locale, toggleLocale, t } = useI18n();
  const tokenId = useId();

  const errorMessage = localErr ?? initialError;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setLocalErr(t('login.error.emptyToken'));
      return;
    }
    setBusy(true);
    setLocalErr(null);
    try {
      await hubApi.loginWithToken(trimmed);
      setToken('');
      await onLoginSuccess();
    } catch (err) {
      setLocalErr(err instanceof ApiError ? err.message : t('login.error.failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative min-h-dvh">
      <div className="fixed top-4 right-4 z-40 flex items-center gap-1.5">
        <ThemeSwitcher />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={toggleLocale}
                aria-label={locale === 'zh-CN' ? t('lang.toggleToEn') : t('lang.toggleToZh')}
                className="h-8"
              />
            }
          >
            {locale === 'zh-CN' ? t('lang.shortEn') : t('lang.shortZh')}
          </TooltipTrigger>
          <TooltipContent>
            {locale === 'zh-CN' ? t('lang.toggleToEn') : t('lang.toggleToZh')}
          </TooltipContent>
        </Tooltip>
      </div>
      <main
        id="main-content"
        className="mx-auto flex min-h-dvh max-w-108 flex-col justify-center px-4 py-12 sm:px-6"
      >
        <form
          onSubmit={handleSubmit}
          className="flex flex-col gap-4 rounded-4xl bg-background p-6 shadow-sm sm:p-7"
        >
          <BrandMark />
          <h1 className="text-lg font-semibold tracking-tight text-foreground">
            {t('login.title')}
          </h1>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={tokenId} className="sr-only">
              ADMIN_TOKENS
            </label>
            <Input
              id={tokenId}
              mono
              type="password"
              className="h-10"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder={t('login.tokenPlaceholder')}
              autoComplete="current-password"
              autoFocus
            />
          </div>
          {errorMessage && (
            <div className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive dark:bg-destructive/15">
              {errorMessage}
            </div>
          )}
          <Button
            type="submit"
            disabled={busy || token.trim().length === 0}
            className="h-10 w-full"
          >
            {busy ? t('login.submitting') : t('login.submit')}
          </Button>
          <p className="text-center text-xs text-muted-foreground">{t('login.memberHint')}</p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onOpenHelp}
            className="self-center"
          >
            {t('login.guideCta')}
          </Button>
        </form>
      </main>
    </div>
  );
}
