import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createDefaultGroupConfig, groupNotifierEnvPrefix } from '../src/defaults.js';
import { sendTestNotifications } from '../src/notify.js';
import type { Env } from '../src/types.js';
import { createTestD1, type SqliteD1Mock } from './d1Mock.js';

const ADMIN_TOKEN = 'admin_notify_redact_test_token_2026';

describe('Notification Error Redaction (sendTestNotifications & POST /v1/admin/notify-test)', () => {
  let db: SqliteD1Mock | null = null;

  afterEach(() => {
    db?.close();
    db = null;
  });

  it('redacts sensitive webhook URLs and Telegram bot tokens in thrown fetch errors across all channels', async () => {
    const groupId = 'home-ultra';
    const prefix = groupNotifierEnvPrefix(groupId);
    const wecomSecretUrl = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=wecom-secret-key';
    const feishuSecretUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/feishu-secret-hook';
    const telegramToken = '123456789:ABCdefGHIjklMNOpqrsTUVwxyz';
    const genericSecretUrl = 'https://hooks.example.test/notify?key=generic-secret-key';

    const cfg = createDefaultGroupConfig('Home Ultra', 'ultra_5x', groupId);
    cfg.notifiers = {
      wecom_webhook: { enabled: true, webhook_url_env: `${prefix}WECOM_WEBHOOK_URL` },
      feishu_webhook: { enabled: true, webhook_url_env: `${prefix}FEISHU_WEBHOOK_URL` },
      telegram_bot: {
        enabled: true,
        bot_token_env: `${prefix}TELEGRAM_BOT_TOKEN`,
        chat_id: '10001',
      },
      generic_webhook: { enabled: true, url_env: `${prefix}GENERIC_WEBHOOK_URL` },
    };

    const env: Env = {
      DB: createTestD1(),
      ADMIN_TOKENS: ADMIN_TOKEN,
      [`${prefix}WECOM_WEBHOOK_URL`]: wecomSecretUrl,
      [`${prefix}FEISHU_WEBHOOK_URL`]: feishuSecretUrl,
      [`${prefix}TELEGRAM_BOT_TOKEN`]: telegramToken,
      [`${prefix}TELEGRAM_CHAT_IDS`]: '10001',
      [`${prefix}GENERIC_WEBHOOK_URL`]: genericSecretUrl,
    };

    const throwingFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.telegram.org')) {
        throw new Error(
          `request failed for https://api.telegram.org/bot${telegramToken}/sendMessage and raw bot${telegramToken}`,
        );
      }
      if (url.includes('qyapi.weixin.qq.com')) {
        throw new Error(`network timeout posting to ${url}`);
      }
      if (url.includes('open.feishu.cn')) {
        throw `connect ECONNREFUSED ${url}`;
      }
      throw new Error(`fetch error for ${url}`);
    };

    const results = await sendTestNotifications(
      groupId,
      cfg,
      env,
      '2026-12-11T00:00:00Z',
      throwingFetch,
    );

    expect(results).toHaveLength(4);
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.error).toBeTruthy();
      expect(r.error).not.toContain('wecom-secret-key');
      expect(r.error).not.toContain('feishu-secret-hook');
      expect(r.error).not.toContain(telegramToken);
      expect(r.error).not.toContain('generic-secret-key');
      expect(r.error).not.toMatch(/https?:\/\//i);
    }

    const byChannel = new Map(results.map((r) => [r.channel, r.error ?? '']));
    expect(byChannel.get('wecom_webhook')).toContain('[redacted-url]');
    expect(byChannel.get('feishu_webhook')).toContain('[redacted-url]');
    expect(byChannel.get('telegram_bot')).toContain('[redacted-url]');
    expect(byChannel.get('telegram_bot')).toContain('bot[redacted]');
    expect(byChannel.get('generic_webhook')).toContain('[redacted-url]');
  });

  it('never leaks raw webhook URLs or Telegram tokens in POST /v1/admin/notify-test HTTP responses', async () => {
    db = createTestD1();
    const groupId = 'home-ultra';
    const prefix = groupNotifierEnvPrefix(groupId);
    const telegramToken = '987654321:XYZ_secret_token_987654';
    const wecomSecretUrl = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=top-secret-wecom';

    const env: Env = {
      DB: db,
      ADMIN_TOKENS: ADMIN_TOKEN,
      [`${prefix}WECOM_WEBHOOK_URL`]: wecomSecretUrl,
      [`${prefix}TELEGRAM_BOT_TOKEN`]: telegramToken,
      [`${prefix}TELEGRAM_CHAT_IDS`]: '20002',
    };

    const throwingFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      throw new Error(`transport failed at ${url} (bot${telegramToken})`);
    };

    const app = createApp({
      now: () => new Date('2026-12-11T00:00:00Z'),
      fetchImpl: throwingFetch,
    });

    const createRes = await app.fetch(
      new Request('https://hub.example.test/v1/admin/groups', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ADMIN_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          group_id: groupId,
          name: 'Home Ultra',
          plan_tier: 'ultra_5x',
          initial_member: { user_id: 'alice', display_name: 'Alice', role: 'admin' },
        }),
      }),
      env,
    );
    expect(createRes.status).toBe(201);

    const cfg = createDefaultGroupConfig('Home Ultra', 'ultra_5x', groupId);
    cfg.notifiers = {
      wecom_webhook: { enabled: true, webhook_url_env: `${prefix}WECOM_WEBHOOK_URL` },
      telegram_bot: {
        enabled: true,
        bot_token_env: `${prefix}TELEGRAM_BOT_TOKEN`,
        chat_id: '20002',
      },
    };

    const putRes = await app.fetch(
      new Request(`https://hub.example.test/v1/admin/config?group_id=${groupId}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${ADMIN_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ group_config: cfg }),
      }),
      env,
    );
    expect(putRes.status).toBe(200);

    const testRes = await app.fetch(
      new Request(`https://hub.example.test/v1/admin/notify-test?group_id=${groupId}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
      }),
      env,
    );
    expect(testRes.status).toBe(200);
    const bodyText = await testRes.text();
    expect(bodyText).not.toContain('top-secret-wecom');
    expect(bodyText).not.toContain(telegramToken);
    expect(bodyText).toContain('[redacted-url]');
    expect(bodyText).toContain('bot[redacted]');
  });

  it('redacts credentials and bare Telegram tokens in HTTP 200 provider error bodies and transport errors', async () => {
    const groupId = 'home-ultra';
    const prefix = groupNotifierEnvPrefix(groupId);
    const bareToken = '123456789:ABCdefGHIjklMNOpqrsTUVwxyz';
    const cfg = createDefaultGroupConfig('Home Ultra', 'ultra_5x', groupId);
    cfg.notifiers = {
      wecom_webhook: { enabled: true, webhook_url_env: `${prefix}WECOM_WEBHOOK_URL` },
      feishu_webhook: { enabled: true, webhook_url_env: `${prefix}FEISHU_WEBHOOK_URL` },
      telegram_bot: {
        enabled: true,
        bot_token_env: `${prefix}TELEGRAM_BOT_TOKEN`,
        chat_id: '10001',
      },
      generic_webhook: { enabled: true, url_env: `${prefix}GENERIC_WEBHOOK_URL` },
    };

    const env: Env = {
      DB: createTestD1(),
      ADMIN_TOKENS: ADMIN_TOKEN,
      [`${prefix}WECOM_WEBHOOK_URL`]: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=sec-w',
      [`${prefix}FEISHU_WEBHOOK_URL`]: 'https://open.feishu.cn/open-apis/bot/v2/hook/sec-f',
      [`${prefix}TELEGRAM_BOT_TOKEN`]: bareToken,
      [`${prefix}TELEGRAM_CHAT_IDS`]: '10001',
      [`${prefix}GENERIC_WEBHOOK_URL`]: 'https://hooks.example.test/notify?token=sec-g',
    };

    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('qyapi.weixin.qq.com')) {
        return new Response(
          JSON.stringify({
            errcode: 93000,
            errmsg: 'invalid webhook https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=sec-w',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('open.feishu.cn')) {
        return new Response(
          JSON.stringify({
            code: 19021,
            msg: 'bad hook key=sec-f at https://open.feishu.cn/open-apis/bot/v2/hook/sec-f',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('api.telegram.org')) {
        return new Response(
          JSON.stringify({
            ok: false,
            description: `Unauthorized for token ${bareToken}`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`transport rejected bare token ${bareToken} and token=sec-g`);
    };

    const results = await sendTestNotifications(
      groupId,
      cfg,
      env,
      '2026-12-11T00:00:00Z',
      mockFetch,
    );

    expect(results).toHaveLength(4);
    for (const r of results) {
      expect(r.ok).toBe(false);
      expect(r.error).toBeTruthy();
      expect(r.error).not.toContain('sec-w');
      expect(r.error).not.toContain('sec-f');
      expect(r.error).not.toContain('sec-g');
      expect(r.error).not.toContain(bareToken);
      expect(r.error).not.toMatch(/https?:\/\//i);
    }
  });
});
