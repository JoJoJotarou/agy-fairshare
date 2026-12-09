import { describe, expect, it } from 'vitest';
import {
  DEVICE_ACTIVE_GUARD_SQL,
  SQL_ALERT_KV_USER_RANGE,
  SQL_BACKFILL_DELETE_DEVICE,
  SQL_CONFIG_KV_INVALIDATE_ALL_CACHES,
  SQL_CRON_EXPIRED_ENROLL_CODES,
  SQL_CRON_GROUPS_RETENTION,
  SQL_CRON_STALE_ALERTS,
  SQL_ENROLL_LOOKUP_BY_KEY,
  SQL_GROUP_DEVICE_OS,
  SQL_GROUP_FIRST_ACTIVE,
  SQL_GROUP_MEMBER_DISPLAY_NAMES,
  SQL_GROUPS_LIST_OPERATOR_ACTIVE,
  SQL_GROUPS_LIST_OPERATOR_ALL,
  SQL_MEMBER_HAS_USAGE,
  SQL_MEMBER_WEB_TOKEN_LOOKUP,
  SQL_POOL_DUAL_WINDOW_QUOTA_SUM,
  SQL_Q1_POOL_DUAL_WINDOW_AGG,
  SQL_Q2_POOL_7D_BREAKDOWN,
  SQL_Q3_USER_POOL_DUAL_WINDOW_SUM,
  SQL_Q4_CALIBRATION_QUIET_AND_DELTA,
  SQL_Q5_AUTH_DEVICE,
  SQL_Q6_AUTH_WEB_SESSION,
  SQL_Q7_ACTIVE_DEVICES_HEALTH,
  SQL_Q8_QUOTA_WINDOW_SINGLE,
  SQL_Q9_CONFIG_KV_GET,
  SQL_Q10_CRON_GLOBAL_PRUNE,
  SQL_Q10_CRON_GROUP_PRUNE,
  SQL_Q11_CRON_EXPIRED_SESSIONS,
  SQL_Q12_POOL_7D_DAILY,
  SQL_RECENT_EVENTS_ALL,
  SQL_RECENT_EVENTS_ALL_CURSOR,
  SQL_RECENT_EVENTS_BY_POOL,
  SQL_RECENT_EVENTS_BY_POOL_CURSOR,
  SQL_RECENT_EVENTS_BY_USER,
  SQL_RECENT_EVENTS_BY_USER_CURSOR,
  SQL_RECENT_EVENTS_BY_USER_POOL,
  SQL_RECENT_EVENTS_BY_USER_POOL_CURSOR,
  SQL_WEB_SESSIONS_DELETE_USER,
} from '../src/db/queries.js';
import { buildInitGroupStatements } from '../src/state.js';
import { createTestD1 } from './d1Mock.js';

function makeEventId(n: number): string {
  return n.toString(16).padStart(64, '0');
}

describe('SQLite schema invariants & 0-SCAN EXPLAIN QUERY PLAN on real runtime SQL', () => {
  it('enforces exactly 8 tables, 0 triggers, and all required secondary indexes from 0001_initial.sql', () => {
    const db = createTestD1();
    try {
      const tables = (
        db.sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

      expect(tables).toEqual([
        'config_kv',
        'devices',
        'global_kv',
        'groups',
        'members',
        'quota_windows',
        'usage_events',
        'web_sessions',
      ]);

      const triggers = db.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
        .all();
      expect(triggers).toHaveLength(0);

      const indexes = (
        db.sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

      expect(indexes).toEqual([
        'idx_config_kv_key',
        'idx_devices_group_status_seen',
        'idx_devices_group_user_seen',
        'idx_events_group_backfill',
        'idx_events_group_pool_ts',
        'idx_events_group_ts',
        'idx_events_group_user_pool_ts',
        'idx_events_ts',
        'idx_groups_status_created',
        'idx_members_group_email',
        'idx_web_sessions_expires',
        'idx_web_sessions_group_user',
      ]);
    } finally {
      db.close();
    }
  });

  it('executes EXPLAIN QUERY PLAN on every exported runtime SQL query with ZERO SCAN and mandatory SEARCH', async () => {
    const db = createTestD1();
    try {
      const nowIso = '2026-12-08T12:00:00Z';
      await db.batch([
        ...buildInitGroupStatements(db, 'grp-alpha', 'Alpha Group', 'ultra_20x', nowIso),
        ...buildInitGroupStatements(db, 'grp-beta', 'Beta Group', 'pro_1x', nowIso),
        db
          .prepare(
            `INSERT INTO members (group_id, user_id, display_name, google_email, role, status, share_weight, web_token_hash, joined_at, created_at)
             VALUES ('grp-alpha', 'alice', 'Alice', 'alice@example.com', 'admin', 'active', 0.5, 'web_tok_hash_a', ?, ?),
                    ('grp-beta', 'alice', 'Alice Beta', 'alice@example.com', 'member', 'active', 1.0, 'web_tok_hash_b', ?, ?)`,
          )
          .bind(nowIso, nowIso, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO devices (group_id, device_id, user_id, token_hash, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms)
             VALUES ('grp-alpha', 'mac-1', 'alice', 'dev_tok_hash_a', 'active', 'macos', '2.1.0', ?, ?, ?, 0),
                    ('grp-beta', 'mac-1', 'alice', 'dev_tok_hash_b', 'active', 'macos', '2.1.0', ?, ?, ?, 0)`,
          )
          .bind(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO web_sessions (session_hash, group_id, user_id, auth_method, credential_hash, expires_at, created_at)
             VALUES ('sess_hash_a', 'grp-alpha', 'alice', 'member_link', 'web_tok_hash_a', '2026-12-15T12:00:00Z', ?)`,
          )
          .bind(nowIso),
        db
          .prepare(
            `INSERT INTO usage_events (group_id, event_id, user_id, device_id, client_app, model, pool_id, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ingested_at, backfill_id)
             VALUES ('grp-alpha', ?, 'alice', 'mac-1', 't3-code', 'gemini-4-neon', 'gemini', 1000, 500, 0, 200, 1.5, 1.0, 1.5, 0, '2026-12-08T11:30:00Z', ?, 'bf_12345678'),
                    ('grp-beta', ?, 'alice', 'mac-1', 't3-code', 'gemini-4-neon', 'gemini', 2000, 0, 0, 400, 3.0, 1.0, 3.0, 0, '2026-12-08T11:30:00Z', ?, NULL)`,
          )
          .bind(makeEventId(1), nowIso, makeEventId(1), nowIso),
      ]);

      const queryCases: Array<{ name: string; sql: string; binds: (string | number)[] }> = [
        {
          name: 'Q1_POOL_DUAL_WINDOW_AGG',
          sql: SQL_Q1_POOL_DUAL_WINDOW_AGG,
          binds: [
            '2026-12-01T12:00:00Z',
            '2026-12-01T12:00:00Z',
            '2026-12-08T11:00:00Z',
            '2026-12-01T12:00:00Z',
            '2026-12-01T12:00:00Z',
            '2026-12-01T12:00:00Z',
            '2026-12-01T12:00:00Z',
            '2026-12-01T12:00:00Z',
            '2026-12-08T07:00:00Z',
            '2026-12-08T07:00:00Z',
            '2026-12-08T11:00:00Z',
            '2026-12-08T07:00:00Z',
            '2026-12-08T07:00:00Z',
            '2026-12-08T07:00:00Z',
            '2026-12-08T07:00:00Z',
            '2026-12-08T07:00:00Z',
            'grp-alpha',
            'gemini',
            '2026-12-01T12:00:00Z',
          ],
        },
        {
          name: 'Q2_POOL_7D_BREAKDOWN',
          sql: SQL_Q2_POOL_7D_BREAKDOWN,
          binds: ['grp-alpha', 'gemini', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z'],
        },
        {
          name: 'Q3_USER_POOL_DUAL_WINDOW_SUM',
          sql: SQL_Q3_USER_POOL_DUAL_WINDOW_SUM,
          binds: [
            '2026-12-01T12:00:00Z',
            '2026-12-08T07:00:00Z',
            'grp-alpha',
            'alice',
            'gemini',
            '2026-12-01T12:00:00Z',
          ],
        },
        {
          name: 'POOL_DUAL_WINDOW_QUOTA_SUM',
          sql: SQL_POOL_DUAL_WINDOW_QUOTA_SUM,
          binds: [
            '2026-12-01T12:00:00Z',
            '2026-12-08T07:00:00Z',
            'grp-alpha',
            'gemini',
            '2026-12-01T12:00:00Z',
            '2026-12-08T12:00:00Z',
          ],
        },
        {
          name: 'Q4_CALIBRATION_QUIET_AND_DELTA',
          sql: SQL_Q4_CALIBRATION_QUIET_AND_DELTA,
          binds: [
            '2026-12-08T10:58:00Z',
            '2026-12-08T11:02:00Z',
            '2026-12-08T11:18:00Z',
            '2026-12-08T11:22:00Z',
            '2026-12-08T11:00:00Z',
            '2026-12-08T11:20:00Z',
            '2026-12-08T11:00:00Z',
            '2026-12-08T11:20:00Z',
            'grp-alpha',
            'gemini',
            '2026-12-08T10:58:00Z',
            '2026-12-08T11:22:00Z',
          ],
        },
        { name: 'Q5_AUTH_DEVICE', sql: SQL_Q5_AUTH_DEVICE, binds: ['dev_tok_hash_a'] },
        {
          name: 'Q6_AUTH_WEB_SESSION',
          sql: SQL_Q6_AUTH_WEB_SESSION,
          binds: ['sess_hash_a', nowIso],
        },
        {
          name: 'Q7_ACTIVE_DEVICES_HEALTH',
          sql: SQL_Q7_ACTIVE_DEVICES_HEALTH,
          binds: ['grp-alpha'],
        },
        {
          name: 'Q8_QUOTA_WINDOW_SINGLE',
          sql: SQL_Q8_QUOTA_WINDOW_SINGLE,
          binds: ['grp-alpha', 'gemini', '5h'],
        },
        {
          name: 'Q9_CONFIG_KV_GET',
          sql: SQL_Q9_CONFIG_KV_GET,
          binds: ['grp-alpha', 'group_config'],
        },
        {
          name: 'Q10_CRON_GLOBAL_PRUNE',
          sql: SQL_Q10_CRON_GLOBAL_PRUNE,
          binds: ['2026-11-08T12:00:00Z'],
        },
        {
          name: 'Q10_CRON_GROUP_PRUNE',
          sql: SQL_Q10_CRON_GROUP_PRUNE,
          binds: ['grp-alpha', '2026-11-08T12:00:00Z'],
        },
        {
          name: 'Q11_CRON_EXPIRED_SESSIONS',
          sql: SQL_Q11_CRON_EXPIRED_SESSIONS,
          binds: [nowIso],
        },
        {
          name: 'Q12_POOL_7D_DAILY',
          sql: SQL_Q12_POOL_7D_DAILY,
          binds: ['grp-alpha', 'gemini', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z'],
        },
        {
          name: 'GROUPS_LIST_OPERATOR_ACTIVE',
          sql: SQL_GROUPS_LIST_OPERATOR_ACTIVE,
          binds: [],
        },
        {
          name: 'GROUPS_LIST_OPERATOR_ALL',
          sql: SQL_GROUPS_LIST_OPERATOR_ALL,
          binds: [],
        },
        { name: 'GROUP_FIRST_ACTIVE', sql: SQL_GROUP_FIRST_ACTIVE, binds: [] },
        { name: 'ENROLL_LOOKUP_BY_KEY', sql: SQL_ENROLL_LOOKUP_BY_KEY, binds: ['enroll:abc'] },
        {
          name: 'MEMBER_WEB_TOKEN_LOOKUP',
          sql: SQL_MEMBER_WEB_TOKEN_LOOKUP,
          binds: ['web_tok_hash_a'],
        },
        {
          name: 'WEB_SESSIONS_DELETE_USER',
          sql: SQL_WEB_SESSIONS_DELETE_USER,
          binds: ['grp-alpha', 'alice'],
        },
        {
          name: 'ALERT_KV_USER_RANGE',
          sql: SQL_ALERT_KV_USER_RANGE,
          binds: ['grp-alpha', 'alert:alice:', 'alert:alice;'],
        },
        { name: 'CRON_GROUPS_RETENTION', sql: SQL_CRON_GROUPS_RETENTION, binds: [] },
        {
          name: 'CRON_EXPIRED_ENROLL_CODES',
          sql: SQL_CRON_EXPIRED_ENROLL_CODES,
          binds: [nowIso],
        },
        {
          name: 'CRON_STALE_ALERTS',
          sql: SQL_CRON_STALE_ALERTS,
          binds: ['2026-11-08T12:00:00Z'],
        },
        {
          name: 'BACKFILL_DELETE_DEVICE',
          sql: SQL_BACKFILL_DELETE_DEVICE,
          binds: [
            'grp-alpha',
            'bf_12345678',
            'alice',
            'mac-1',
            'grp-alpha',
            'mac-1',
            'dev_tok_hash_a',
          ],
        },
        { name: 'MEMBER_HAS_USAGE', sql: SQL_MEMBER_HAS_USAGE, binds: ['grp-alpha', 'alice'] },
        {
          name: 'CONFIG_KV_INVALIDATE_ALL_CACHES',
          sql: SQL_CONFIG_KV_INVALIDATE_ALL_CACHES,
          binds: ['grp-alpha'],
        },
        {
          name: 'GROUP_MEMBER_DISPLAY_NAMES',
          sql: SQL_GROUP_MEMBER_DISPLAY_NAMES,
          binds: ['grp-alpha'],
        },
        {
          name: 'GROUP_DEVICE_OS',
          sql: SQL_GROUP_DEVICE_OS,
          binds: ['grp-alpha'],
        },
        {
          name: 'RECENT_EVENTS_ALL',
          sql: SQL_RECENT_EVENTS_ALL,
          binds: ['grp-alpha', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z', 31],
        },
        {
          name: 'RECENT_EVENTS_ALL_CURSOR',
          sql: SQL_RECENT_EVENTS_ALL_CURSOR,
          binds: [
            'grp-alpha',
            '2026-12-01T12:00:00Z',
            '2026-12-08T11:30:00Z',
            '2026-12-08T11:30:00Z',
            '2026-12-08T11:30:00Z',
            makeEventId(1),
            31,
          ],
        },
        {
          name: 'RECENT_EVENTS_BY_POOL',
          sql: SQL_RECENT_EVENTS_BY_POOL,
          binds: ['grp-alpha', 'gemini', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z', 31],
        },
        {
          name: 'RECENT_EVENTS_BY_POOL_CURSOR',
          sql: SQL_RECENT_EVENTS_BY_POOL_CURSOR,
          binds: [
            'grp-alpha',
            'gemini',
            '2026-12-01T12:00:00Z',
            '2026-12-08T11:30:00Z',
            '2026-12-08T11:30:00Z',
            '2026-12-08T11:30:00Z',
            makeEventId(1),
            31,
          ],
        },
        {
          name: 'RECENT_EVENTS_BY_USER',
          sql: SQL_RECENT_EVENTS_BY_USER,
          binds: ['grp-alpha', 'alice', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z', 31],
        },
        {
          name: 'RECENT_EVENTS_BY_USER_CURSOR',
          sql: SQL_RECENT_EVENTS_BY_USER_CURSOR,
          binds: [
            'grp-alpha',
            'alice',
            '2026-12-01T12:00:00Z',
            '2026-12-08T11:30:00Z',
            '2026-12-08T11:30:00Z',
            '2026-12-08T11:30:00Z',
            makeEventId(1),
            31,
          ],
        },
        {
          name: 'RECENT_EVENTS_BY_USER_POOL',
          sql: SQL_RECENT_EVENTS_BY_USER_POOL,
          binds: [
            'grp-alpha',
            'alice',
            'gemini',
            '2026-12-01T12:00:00Z',
            '2026-12-08T12:00:00Z',
            31,
          ],
        },
        {
          name: 'RECENT_EVENTS_BY_USER_POOL_CURSOR',
          sql: SQL_RECENT_EVENTS_BY_USER_POOL_CURSOR,
          binds: [
            'grp-alpha',
            'alice',
            'gemini',
            '2026-12-01T12:00:00Z',
            '2026-12-08T11:30:00Z',
            '2026-12-08T11:30:00Z',
            '2026-12-08T11:30:00Z',
            makeEventId(1),
            31,
          ],
        },
      ];

      for (const tc of queryCases) {
        const rows = db.sqlite.prepare(`EXPLAIN QUERY PLAN ${tc.sql}`).all(...tc.binds) as Array<{
          detail: string;
        }>;
        const plan = rows.map((r) => r.detail).join(' | ');
        expect(
          plan,
          `${tc.name} unexpectedly performed SCAN:\n${tc.sql}\nPlan: ${plan}`,
        ).not.toContain('SCAN');
        expect(plan, `${tc.name} missing SEARCH:\n${tc.sql}\nPlan: ${plan}`).toContain('SEARCH');
      }
    } finally {
      db.close();
    }
  });

  it('enforces multi-group physical isolation and blocks removed-member auth & guarded writes', async () => {
    const db = createTestD1();
    try {
      const nowIso = '2026-12-08T12:00:00Z';
      await db.batch([
        ...buildInitGroupStatements(db, 'grp-alpha', 'Alpha Group', 'ultra_20x', nowIso),
        ...buildInitGroupStatements(db, 'grp-beta', 'Beta Group', 'pro_1x', nowIso),
        db
          .prepare(
            `INSERT INTO members (group_id, user_id, display_name, role, status, share_weight, web_token_hash, joined_at, created_at)
             VALUES ('grp-alpha', 'alice', 'Alice A', 'admin', 'active', 1.0, 'web_a', ?, ?),
                    ('grp-beta', 'alice', 'Alice B', 'member', 'active', 1.0, 'web_b', ?, ?)`,
          )
          .bind(nowIso, nowIso, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO devices (group_id, device_id, user_id, token_hash, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms)
             VALUES ('grp-alpha', 'mac-1', 'alice', 'tok_a', 'active', 'macos', '2.1.0', ?, ?, ?, 0),
                    ('grp-beta', 'mac-1', 'alice', 'tok_b', 'active', 'macos', '2.1.0', ?, ?, ?, 0)`,
          )
          .bind(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO usage_events (group_id, event_id, user_id, device_id, client_app, model, pool_id, input_tokens, cache_read_tokens, cache_creation_tokens, output_tokens, api_usd, quota_multiplier, quota_usd, is_unpriced, event_ts, ingested_at)
             VALUES ('grp-alpha', ?, 'alice', 'mac-1', 't3-code', 'gemini-4-neon', 'gemini', 1000, 0, 0, 100, 10.0, 1.0, 10.0, 0, '2026-12-08T11:30:00Z', ?),
                    ('grp-beta', ?, 'alice', 'mac-1', 't3-code', 'gemini-4-neon', 'gemini', 1000, 0, 0, 100, 99.0, 1.0, 99.0, 0, '2026-12-08T11:30:00Z', ?)`,
          )
          .bind(makeEventId(10), nowIso, makeEventId(10), nowIso),
      ]);

      // Multi-group isolation: same user_id & event_id in grp-alpha and grp-beta remain physically isolated
      const alphaSum = db.sqlite
        .prepare(SQL_Q3_USER_POOL_DUAL_WINDOW_SUM)
        .get(
          '2026-12-01T00:00:00Z',
          '2026-12-08T07:00:00Z',
          'grp-alpha',
          'alice',
          'gemini',
          '2026-12-01T00:00:00Z',
        ) as { quota_usd_7d: number; quota_usd_5h: number };
      expect(alphaSum.quota_usd_5h).toBeCloseTo(10.0, 6);

      const betaSum = db.sqlite
        .prepare(SQL_Q3_USER_POOL_DUAL_WINDOW_SUM)
        .get(
          '2026-12-01T00:00:00Z',
          '2026-12-08T07:00:00Z',
          'grp-beta',
          'alice',
          'gemini',
          '2026-12-01T00:00:00Z',
        ) as { quota_usd_7d: number; quota_usd_5h: number };
      expect(betaSum.quota_usd_5h).toBeCloseTo(99.0, 6);

      // Auth succeeds before removal
      expect(db.sqlite.prepare(SQL_Q5_AUTH_DEVICE).get('tok_a')).toBeDefined();

      // Remove alice in grp-alpha ONLY -> grp-alpha device auth & DEVICE_ACTIVE_GUARD_SQL immediately reject,
      // while grp-beta alice remains completely unaffected!
      db.sqlite
        .prepare(
          `UPDATE members SET status = 'removed' WHERE group_id = 'grp-alpha' AND user_id = 'alice'`,
        )
        .run();

      expect(db.sqlite.prepare(SQL_Q5_AUTH_DEVICE).get('tok_a')).toBeUndefined();
      expect(db.sqlite.prepare(SQL_Q5_AUTH_DEVICE).get('tok_b')).toBeDefined();

      const guardCheckA = db.sqlite
        .prepare(`SELECT 1 AS ok WHERE 1 = 1${DEVICE_ACTIVE_GUARD_SQL}`)
        .get('grp-alpha', 'mac-1', 'tok_a');
      expect(guardCheckA).toBeUndefined();

      const guardCheckB = db.sqlite
        .prepare(`SELECT 1 AS ok WHERE 1 = 1${DEVICE_ACTIVE_GUARD_SQL}`)
        .get('grp-beta', 'mac-1', 'tok_b');
      expect(guardCheckB).toEqual({ ok: 1 });
    } finally {
      db.close();
    }
  });
});
