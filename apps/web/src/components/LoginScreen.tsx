import { type FormEvent, useId, useState } from 'react';
import { ApiError, hubApi } from '@/api';
import { BrandMark } from '@/components/Header';
import { ThemeSwitcher } from '@/components/shared/AppPrimitives';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export interface LoginScreenProps {
  initialError: string | null;
  onLoginSuccess: () => Promise<void>;
  onOpenHelp: () => void;
}

export function LoginScreen({ initialError, onLoginSuccess, onOpenHelp }: LoginScreenProps) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const tokenId = useId();

  const errorMessage = localErr ?? initialError;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setLocalErr('请输入 ADMIN_TOKENS');
      return;
    }
    setBusy(true);
    setLocalErr(null);
    try {
      await hubApi.loginWithToken(trimmed);
      setToken('');
      await onLoginSuccess();
    } catch (err) {
      setLocalErr(err instanceof ApiError ? err.message : '登录失败，请检查 ADMIN_TOKENS');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative min-h-dvh">
      <div className="fixed top-4 right-4 z-40">
        <ThemeSwitcher />
      </div>
      <main
        id="main-content"
        className="mx-auto flex min-h-dvh max-w-108 flex-col justify-center px-4 py-12 sm:px-6"
      >
        <form
          onSubmit={handleSubmit}
          className="flex flex-col gap-4 rounded-4xl bg-card p-6 sm:p-7"
        >
          <BrandMark />
          <h1 className="text-lg font-semibold tracking-tight text-foreground">管理员登录</h1>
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
              placeholder="粘贴 ADMIN_TOKENS"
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
            {busy ? '登录中…' : '登录'}
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            家庭成员请通过管理员分享的专属链接免密登录
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onOpenHelp}
            className="self-center"
          >
            查看使用指南与 4 端配置
          </Button>
        </form>
      </main>
    </div>
  );
}
