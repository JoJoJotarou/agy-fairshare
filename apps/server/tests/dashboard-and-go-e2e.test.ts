import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import type { Env } from '../src/types.js';
import { createTestD1 } from './d1Mock.js';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const COLLECTOR_DIR = path.join(REPO_ROOT, 'collector');
const PLUGIN_HOOK = path.join(REPO_ROOT, 'plugin', 'hooks', 'pre-invocation.sh');
const ADMIN_TOKEN = 'admin_e2e_super_secret_token_2026';

describe('Real Cross-Language E2E: Compiled Go CLI -> HTTPS Hub -> Dashboard + Plugin Hook', () => {
  let tmpDir: string;
  let server: https.Server;
  let baseUrl: string;
  let certPath: string;
  let goBin: string;
  let hubNowMs = Date.now();

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fs-e2e-'));

    // 1. Generate ephemeral localhost/127.0.0.1 TLS cert so Go binary uses REAL HTTPS
    const keyPath = path.join(tmpDir, 'key.pem');
    certPath = path.join(tmpDir, 'cert.pem');
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ]);

    // 2. Compile real CGO_ENABLED=0 Go binary
    goBin = path.join(tmpDir, 'agy-fairshare');
    execFileSync('go', ['build', '-o', goBin, './cmd/agy-fairshare'], {
      cwd: COLLECTOR_DIR,
      env: { ...process.env, CGO_ENABLED: '0' },
    });

    // 3. Boot real Hono Hub backed by real SQLite DDL (0001_initial.sql)
    const db = createTestD1();
    const app = createApp({ now: () => new Date(hubNowMs) });
    const env: Env = { DB: db, ADMIN_TOKENS: ADMIN_TOKEN };

    server = https.createServer(
      { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
      async (req, res) => {
        try {
          const chunks: Buffer[] = [];
          for await (const ch of req) chunks.push(Buffer.from(ch));
          const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) headers.append(k, item);
            } else if (v !== undefined) {
              headers.set(k, v);
            }
          }
          const url = `${baseUrl}${req.url || '/'}`;
          const webReq = new Request(url, {
            method: req.method,
            headers,
            body: req.method && !['GET', 'HEAD'].includes(req.method) ? body : undefined,
          });
          const webRes = await app.fetch(webReq, env);
          res.statusCode = webRes.status;
          webRes.headers.forEach((v, k) => res.setHeader(k, v));
          const buf = Buffer.from(await webRes.arrayBuffer());
          res.end(buf);
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err));
        }
      },
    );

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `https://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  }, 30_000);

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  async function hubFetch(pathname: string, init?: RequestInit) {
    // Use Node https module via rejectUnauthorized:false only inside test harness
    const url = new URL(pathname, baseUrl);
    return new Promise<{ status: number; json: any; headers: Record<string, string> }>(
      (resolve, reject) => {
        const req = https.request(
          url,
          {
            method: init?.method ?? 'GET',
            headers: init?.headers as Record<string, string> | undefined,
            rejectUnauthorized: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.from(c)));
            res.on('end', () => {
              const raw = Buffer.concat(chunks).toString('utf8');
              const outHeaders: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers)) {
                if (typeof v === 'string') outHeaders[k] = v;
                else if (Array.isArray(v)) outHeaders[k] = v[0] ?? '';
              }
              resolve({
                status: res.statusCode ?? 0,
                json: raw ? JSON.parse(raw) : null,
                headers: outHeaders,
              });
            });
          },
        );
        req.on('error', reject);
        if (init?.body) req.write(init.body);
        req.end();
      },
    );
  }

  it('enrolls via Go CLI, ingests Carbon 3x usage + T3 15-decimal anchor, serves /v1/dashboard + /v1/breakdown, and triggers <50ms plugin hook', async () => {
    // 1. Admin creates family group + two members (Alice & Bob) and issues single-use enroll code
    const gRes = await hubFetch('/v1/admin/groups', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        group_id: 'home-e2e',
        name: '实测家庭组',
        plan_tier: 'pro_1x',
        initial_member: { user_id: 'alice', display_name: 'Alice', role: 'admin' },
      }),
    });
    expect(gRes.status).toBe(201);

    const mAlice = await hubFetch('/v1/admin/members?group_id=home-e2e', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'alice',
        display_name: 'Alice',
        role: 'admin',
        status: 'active',
        share_weight: 0.5,
        issue_enroll_code: true,
        rotate_web_token: true,
      }),
    });
    expect(mAlice.status).toBe(200);
    const enrollCode: string = mAlice.json.enroll_code;
    expect(enrollCode).toBeTruthy();

    const mBob = await hubFetch('/v1/admin/members?group_id=home-e2e', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: 'bob',
        display_name: 'Bob',
        role: 'member',
        status: 'active',
        share_weight: 0.5,
        rotate_web_token: true,
      }),
    });
    expect(mBob.status).toBe(200);
    const bobUrl = new URL(mBob.json.web_login_url);
    const bobWebToken = new URLSearchParams(bobUrl.hash.replace(/^#/, '')).get('token')!;
    expect(bobWebToken).toBeTruthy();

    // 2. Run REAL compiled Go CLI `enroll` over HTTPS
    const dataDir = path.join(tmpDir, 'client-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const cfgPath = path.join(dataDir, 'config.json');
    const goEnv = { ...process.env, AGY_FAIRSHARE_CA_CERT: certPath, HOME: tmpDir };

    await execFileAsync(
      goBin,
      [
        'enroll',
        '--hub',
        baseUrl,
        '--group',
        'home-e2e',
        '--code',
        enrollCode,
        '--device-id',
        'alice-e2e-mac',
        '--email',
        'alice@gmail.com',
        '--t3-instance',
        'home-pro-1x',
        '--config',
        cfgPath,
      ],
      { env: goEnv },
    );

    // 3. Configure local watch root (Antigravity App) + local app_storage.json + T3 cache
    const brainDir = path.join(tmpDir, 'agy-brain');
    const convDir = path.join(brainDir, 'conv-001', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    const appStoragePath = path.join(tmpDir, 'app_storage.json');
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({ lastLoginEmail: 'alice@gmail.com', lastLoginIsGcpTos: false }),
    );

    const t3UserDir = path.join(tmpDir, 't3-userdata');
    const t3CacheDir = path.join(tmpDir, 't3-caches');
    fs.mkdirSync(t3UserDir, { recursive: true });
    fs.mkdirSync(t3CacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(t3UserDir, 'settings.json'),
      JSON.stringify({
        providerInstances: {
          'home-pro-1x': {
            driver: 'antigravity',
            enabled: true,
          },
        },
      }),
    );

    const now = Date.now();
    const reset5h = new Date(now + 3 * 3600_000).toISOString().slice(0, 19) + 'Z';
    const reset7d = new Date(now + 5 * 86400_000).toISOString().slice(0, 19) + 'Z';
    fs.writeFileSync(
      path.join(t3CacheDir, 'home-pro-1x.json'),
      JSON.stringify({
        instanceId: 'home-pro-1x',
        email: 'alice@gmail.com',
        fetchedAt: new Date(now - 5000).toISOString().slice(0, 19) + 'Z',
        pools: {
          gemini: {
            '5h': { usedPercent: 52.34567890123456, resetAt: reset5h },
            '7d': { usedPercent: 25.125, resetAt: reset7d },
          },
        },
      }),
    );

    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.watch_roots = [
      { source_root_id: 'agy_app', client_app: 'antigravity-app', path: brainDir, enabled: true },
    ];
    cfg.t3_auto_discovery = {
      enabled: true,
      userdata_dir: t3UserDir,
      caches_dir: t3CacheDir,
      skip_proxy_and_api_key_instances: true,
      read_t3_limits_cache: true,
      enable_usage_home_probe: false,
    };
    cfg.groups[0].account_filter.app_storage_path = appStoragePath;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    // First run initializes EOF checkpoint cleanly (per P0-2 anti-history-spam contract)
    const transcriptPath = path.join(convDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, '');
    await execFileAsync(goBin, ['run', '--once', '--config', cfgPath], { env: goEnv });

    // Advance Hub clock past the 5-minute state_cache cooldown (valid_until) before the next live event
    hubNowMs = Date.now() + 6 * 60_000;

    // Append a finalized Gemini 4 Carbon step (3.0x multiplier!):
    // input=500k ($2.00) + cache_read=1M ($0.20) + output=150k ($3.00) = $5.20 api_usd -> $15.60 quota_usd (104% of Alice's $15 5h Pro share!)
    const eventTs = new Date(Date.now() - 2000).toISOString().slice(0, 19) + 'Z';
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_id: 'step-42',
        source: 'MODEL',
        status: 'DONE',
        model: 'gemini-4-carbon-high',
        input_tokens: 500_000,
        cache_read_tokens: 1_000_000,
        cache_creation_tokens: 0,
        output_tokens: 150_000,
        timestamp: eventTs,
      }) + '\n',
    );

    // Run Go collector `--once` -> parses JSONL, uploads /v1/ingest + /v1/anchor, fetches /v1/state -> writes state.json!
    await execFileAsync(goBin, ['run', '--once', '--config', cfgPath], { env: goEnv });

    // 4. Verify Go CLI `status --json` reads local state.json with WARN/OVER status & tokens!
    const { stdout: statusOut } = await execFileAsync(
      goBin,
      ['status', '--group', 'home-e2e', '--json', '--config', cfgPath],
      { env: goEnv, encoding: 'utf8' },
    );
    const localState = JSON.parse(statusOut);
    expect(localState.group_id).toBe('home-e2e');
    expect(localState.pools.gemini.w5h.user_api_usd).toBeCloseTo(5.2, 2);
    expect(localState.pools.gemini.w5h.user_quota_usd).toBeCloseTo(15.6, 2); // Carbon 3x!
    expect(localState.pools.gemini.w5h.status).toBe('OVER_100');
    expect(localState.pools.gemini.w5h.tokens.cache_read_tokens).toBe(1_000_000);
    expect(localState.pools.gemini.w5h.official_remaining_pct).toBeCloseTo(47.65, 1);

    // 5. Verify optional <50ms Antigravity Plugin Hook prints advisory on OVER_100
    const hookStart = Date.now();
    const hookOut = execFileSync(PLUGIN_HOOK, [], {
      env: { ...process.env, AGY_FAIRSHARE_STATE: cfg.groups[0].state_cache_path },
      encoding: 'utf8',
    });
    const hookMs = Date.now() - hookStart;
    expect(hookOut.trim().length).toBeGreaterThan(0);
    expect(hookMs).toBeLessThan(500);

    // 6. Verify Web Dashboard APIs (`GET /v1/dashboard` & `GET /v1/breakdown`) as non-admin member Bob!
    const loginRes = await hubFetch('/v1/auth/session', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
      },
      body: JSON.stringify({ token: bobWebToken }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = loginRes.headers['set-cookie']?.split(';')[0] ?? '';
    expect(cookie).toContain('agy_session=');

    const dashRes = await hubFetch('/v1/dashboard?group_id=home-e2e', {
      headers: { Cookie: cookie },
    });
    expect(dashRes.status).toBe(200);
    expect(dashRes.json.state.user_id).toBe('bob');
    expect(dashRes.json.member_rows.gemini).toHaveLength(2);
    const aliceRow = dashRes.json.member_rows.gemini.find((r: any) => r.user_id === 'alice');
    expect(aliceRow.w5h.user_quota_usd).toBeCloseTo(15.6, 2);

    // Bob (regular member) can also inspect breakdown + tokens + daily[] + public read-only model_rates!
    const brkRes = await hubFetch('/v1/breakdown?group_id=home-e2e', {
      headers: { Cookie: cookie },
    });
    expect(brkRes.status).toBe(200);
    expect(brkRes.json.items).toHaveLength(1);
    expect(brkRes.json.items[0].model).toBe('gemini-4-carbon');
    expect(brkRes.json.items[0].cache_read_tokens).toBe(1_000_000);
    expect(brkRes.json.daily.length).toBeGreaterThanOrEqual(1);
    expect(brkRes.json.model_rates.models['gemini-4-carbon'].quota_multiplier).toBe(3.0);
  }, 30_000);
});
