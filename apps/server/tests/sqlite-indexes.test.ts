import { describe, expect, it } from 'vitest';
import {
  buildQ1RollupsSql,
  buildQ2RollupsDailySql,
  buildQ2RollupsItemsSql,
  buildQ3RollupsUserSumSql,
  buildQ4RollupsDeltaSql,
  buildPoolDualWindowRollupsSql,
  buildRollbackCleanupRollupsSql,
  buildRollbackDeleteSegmentsSql,
  buildSegmentsByHoursSql,
  buildUserSegmentsByHoursSql,
  DEVICE_ACTIVE_GUARD_SQL,
  GROUP_WRITE_TOKEN_GUARD_SQL,
  SQL_ALERT_KV_USER_RANGE,
  SQL_BACKFILL_SELECT_ADMIN,
  SQL_BACKFILL_SELECT_DEVICE,
  SQL_CONFIG_KV_CAL_RANGE,
  SQL_CONFIG_KV_INVALIDATE_ALL_CACHES,
  SQL_CONFIG_KV_INVALIDATE_STATE_AND_7D,
  SQL_CONFIG_KV_KEY_AND_STATE_VERSION,
  SQL_CONFIG_KV_STATE_AND_VERSION,
  SQL_CRON_BUMP_USAGE_VERSION_IF_EXPIRED,
  SQL_CRON_EXPIRED_ENROLL_CODES,
  SQL_CRON_GROUPS_RETENTION,
  SQL_CRON_PRUNE_ROLLUPS,
  SQL_CRON_PRUNE_SEGMENTS,
  SQL_CRON_STALE_ALERTS,
  SQL_DEVICE_HAS_USAGE,
  SQL_ENROLL_LOOKUP_BY_KEY,
  SQL_GLOBAL_KV_GET,
  SQL_GLOBAL_KV_UPSERT,
  SQL_GROUP_FIRST_ACTIVE,
  SQL_GROUP_MEMBER_DISPLAY_NAMES,
  SQL_GROUP_USAGE_VERSION,
  SQL_GROUPS_LIST_OPERATOR_ACTIVE,
  SQL_GROUPS_LIST_OPERATOR_ALL,
  SQL_HAS_USAGE_AFTER_ROLLUPS,
  SQL_HAS_USAGE_AFTER_SEGMENTS,
  SQL_MEMBER_HAS_USAGE,
  SQL_MEMBER_WEB_TOKEN_LOOKUP,
  SQL_Q2_ROLLUPS_DAILY,
  SQL_Q2_ROLLUPS_ITEMS,
  SQL_Q5_AUTH_DEVICE,
  SQL_Q6_AUTH_WEB_SESSION,
  SQL_Q7_ACTIVE_DEVICES_HEALTH,
  SQL_Q8_QUOTA_WINDOW_SINGLE,
  SQL_Q9_CONFIG_KV_GET,
  SQL_Q11_CRON_EXPIRED_SESSIONS,
  SQL_RECENT_SEGMENTS_GROUP_FIRST,
  SQL_RECENT_SEGMENTS_GROUP_HOUR_NEXT,
  SQL_RECENT_SEGMENTS_GROUP_NEXT,
  SQL_RECENT_SEGMENTS_USER_FIRST,
  SQL_RECENT_SEGMENTS_USER_HOUR_NEXT,
  SQL_RECENT_SEGMENTS_USER_NEXT,
  SQL_WEB_SESSIONS_DELETE_USER,
} from '../src/db/queries.js';
import {
  buildSharesSnapshotGuard,
  SQL_SHARES_CUSTOM_ACTIVE_UPDATE,
  SQL_SHARES_CUSTOM_INACTIVE_UPDATE,
  SQL_SHARES_EQUAL_UPDATE,
} from '../src/routes/groups.js';
import {
  buildFamilySeatLimitGuard,
  SQL_ACTIVE_WEIGHTED_MEMBER_SUMMARY,
  SQL_MEMBER_BATCH_DIAGNOSTIC,
  SQL_MEMBER_SEAT_COUNTS,
  SQL_SHARE_MODE_REACTIVATION_WEIGHT_EXPR,
} from '../src/routes/members.js';
import { SQL_RESOLVE_GROUP_ADMIN_USER_ID } from '../src/routes/windows.js';
import { buildInitGroupStatements } from '../src/state.js';
import { queryUserDualWindowSum } from '../src/storage/usageStore.js';
import { createTestD1 } from './d1Mock.js';
import { insertTestSegment, makeEventId } from './test-helpers.js';

describe('SQLite schema invariants & 0-SCAN EXPLAIN QUERY PLAN on real runtime SQL', () => {
  it('enforces exactly 9 tables (WITHOUT ROWID usage_segments + usage_rollups), 0 triggers, and all required secondary indexes from 0001_initial.sql', () => {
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
        'usage_rollups',
        'usage_segments',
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
        'idx_groups_status_created',
        'idx_members_group_email',
        'idx_segments_group_backfill',
        'idx_segments_group_device_hour',
        'idx_segments_group_user_hour',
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
      ]);

      insertTestSegment(db, {
        groupId: 'grp-alpha',
        userId: 'alice',
        deviceId: 'mac-1',
        backfillId: 'bf_12345678',
        ingestedAt: nowIso,
        events: [
          {
            eventId: makeEventId(1),
            eventTs: '2026-12-08T11:30:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            inputTokens: 1000,
            cacheReadTokens: 500,
            outputTokens: 200,
            apiUsd: 1.5,
            quotaUsd: 1.5,
          },
        ],
      });
      insertTestSegment(db, {
        groupId: 'grp-beta',
        userId: 'alice',
        deviceId: 'mac-1',
        ingestedAt: nowIso,
        events: [
          {
            eventId: makeEventId(1),
            eventTs: '2026-12-08T11:30:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            inputTokens: 2000,
            outputTokens: 400,
            apiUsd: 3.0,
            quotaUsd: 3.0,
          },
        ],
      });

      const memberSeatGuard = buildFamilySeatLimitGuard(
        'grp-alpha',
        'new-user',
        'member',
        'active',
      );
      const memberExistingSeatGuard = buildFamilySeatLimitGuard(
        'grp-alpha',
        'alice',
        'member',
        'active',
        true,
      );
      const adminSeatGuard = buildFamilySeatLimitGuard('grp-alpha', 'new-user', 'admin', 'active');
      const sharesGuardEmpty = buildSharesSnapshotGuard('grp-alpha', []);
      const sharesGuardSet = buildSharesSnapshotGuard('grp-alpha', ['alice', 'bob']);

      const queryCases: Array<{
        name: string;
        sql: string;
        binds: (string | number)[];
        requireSearch?: boolean;
      }> = [
        {
          name: 'Q1_ROLLUPS',
          sql: buildQ1RollupsSql(2),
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
            '2026-12-01T12:00:00Z',
            '2026-12-08T07:00:00Z',
          ],
        },
        {
          name: 'SEGMENTS_BY_HOURS',
          sql: buildSegmentsByHoursSql(2),
          binds: ['grp-alpha', '2026-12-01T12:00:00Z', '2026-12-08T07:00:00Z'],
        },
        {
          name: 'Q2_ROLLUPS_ITEMS',
          sql: SQL_Q2_ROLLUPS_ITEMS,
          binds: ['grp-alpha', 'gemini', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z'],
        },
        {
          name: 'Q2_ROLLUPS_DAILY',
          sql: SQL_Q2_ROLLUPS_DAILY,
          binds: ['grp-alpha', 'gemini', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z'],
        },
        {
          name: 'Q3_ROLLUPS_USER_SUM',
          sql: buildQ3RollupsUserSumSql(2),
          binds: [
            '2026-12-01T12:00:00Z',
            '2026-12-08T07:00:00Z',
            'grp-alpha',
            'gemini',
            '2026-12-01T12:00:00Z',
            '2026-12-01T12:00:00Z',
            '2026-12-08T07:00:00Z',
            'alice',
          ],
        },
        {
          name: 'USER_SEGMENTS_BY_HOURS',
          sql: buildUserSegmentsByHoursSql(2),
          binds: ['grp-alpha', 'alice', '2026-12-01T12:00:00Z', '2026-12-08T07:00:00Z'],
        },
        {
          name: 'POOL_DUAL_WINDOW_ROLLUPS',
          sql: buildPoolDualWindowRollupsSql(2),
          binds: [
            '2026-12-01T12:00:00Z',
            '2026-12-08T07:00:00Z',
            'grp-alpha',
            'gemini',
            '2026-12-01T12:00:00Z',
            '2026-12-08T12:00:00Z',
            '2026-12-01T12:00:00Z',
            '2026-12-08T12:00:00Z',
          ],
        },
        {
          name: 'Q4_ROLLUPS_DELTA',
          sql: buildQ4RollupsDeltaSql(2),
          binds: [
            'grp-alpha',
            'gemini',
            '2026-12-08T08:00:00Z',
            '2026-12-08T11:00:00Z',
            '2026-12-08T08:00:00Z',
            '2026-12-08T11:00:00Z',
          ],
        },
        {
          name: 'HAS_USAGE_AFTER_ROLLUPS',
          sql: SQL_HAS_USAGE_AFTER_ROLLUPS,
          binds: ['grp-alpha', 'gemini', '2026-12-08T11:00:00Z'],
        },
        {
          name: 'HAS_USAGE_AFTER_SEGMENTS',
          sql: SQL_HAS_USAGE_AFTER_SEGMENTS,
          binds: ['grp-alpha', '2026-12-08T11:00:00Z'],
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
          name: 'CONFIG_KV_STATE_AND_VERSION',
          sql: SQL_CONFIG_KV_STATE_AND_VERSION,
          binds: ['grp-alpha'],
        },
        {
          name: 'CONFIG_KV_KEY_AND_STATE_VERSION',
          sql: SQL_CONFIG_KV_KEY_AND_STATE_VERSION,
          binds: ['grp-alpha', 'breakdown_cache:5h'],
        },
        {
          name: 'CONFIG_KV_CAL_RANGE',
          sql: SQL_CONFIG_KV_CAL_RANGE,
          binds: ['grp-alpha'],
        },
        {
          name: 'CRON_PRUNE_SEGMENTS',
          sql: SQL_CRON_PRUNE_SEGMENTS,
          binds: ['grp-alpha', 'grp-alpha', '2026-11-08T12:00:00Z'],
        },
        {
          name: 'CRON_PRUNE_ROLLUPS',
          sql: SQL_CRON_PRUNE_ROLLUPS,
          binds: ['grp-alpha', '2026-11-08T12:00:00Z'],
        },
        {
          name: 'Q11_CRON_EXPIRED_SESSIONS',
          sql: SQL_Q11_CRON_EXPIRED_SESSIONS,
          binds: [nowIso],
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
          name: 'BACKFILL_SELECT_DEVICE',
          sql: SQL_BACKFILL_SELECT_DEVICE,
          binds: ['grp-alpha', 'bf_12345678', 'alice', 'mac-1'],
        },
        {
          name: 'BACKFILL_SELECT_ADMIN',
          sql: SQL_BACKFILL_SELECT_ADMIN,
          binds: ['grp-alpha', 'bf_12345678'],
        },
        { name: 'MEMBER_HAS_USAGE', sql: SQL_MEMBER_HAS_USAGE, binds: ['grp-alpha', 'alice'] },
        { name: 'DEVICE_HAS_USAGE', sql: SQL_DEVICE_HAS_USAGE, binds: ['grp-alpha', 'mac-1'] },
        {
          name: 'CONFIG_KV_INVALIDATE_ALL_CACHES',
          sql: SQL_CONFIG_KV_INVALIDATE_ALL_CACHES,
          binds: ['grp-alpha'],
        },
        {
          name: 'CONFIG_KV_INVALIDATE_STATE_AND_7D',
          sql: SQL_CONFIG_KV_INVALIDATE_STATE_AND_7D,
          binds: ['grp-alpha'],
        },
        {
          name: 'GROUP_MEMBER_DISPLAY_NAMES',
          sql: SQL_GROUP_MEMBER_DISPLAY_NAMES,
          binds: ['grp-alpha'],
        },
        {
          name: 'RECENT_SEGMENTS_GROUP_FIRST',
          sql: SQL_RECENT_SEGMENTS_GROUP_FIRST,
          binds: ['grp-alpha', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z', 32],
        },
        {
          name: 'RECENT_SEGMENTS_GROUP_NEXT',
          sql: SQL_RECENT_SEGMENTS_GROUP_NEXT,
          binds: ['grp-alpha', '2026-12-01T12:00:00Z', '2026-12-08T11:00:00Z', 'mac-1:b1', 32],
        },
        {
          name: 'RECENT_SEGMENTS_USER_FIRST',
          sql: SQL_RECENT_SEGMENTS_USER_FIRST,
          binds: ['grp-alpha', 'alice', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z', 32],
        },
        {
          name: 'RECENT_SEGMENTS_USER_NEXT',
          sql: SQL_RECENT_SEGMENTS_USER_NEXT,
          binds: [
            'grp-alpha',
            'alice',
            '2026-12-01T12:00:00Z',
            '2026-12-08T11:00:00Z',
            'mac-1:b1',
            32,
          ],
        },
        {
          name: 'RECENT_SEGMENTS_GROUP_HOUR_NEXT',
          sql: SQL_RECENT_SEGMENTS_GROUP_HOUR_NEXT,
          binds: ['grp-alpha', '2026-12-08T11:00:00Z', 'mac-1:b1', 60],
        },
        {
          name: 'RECENT_SEGMENTS_USER_HOUR_NEXT',
          sql: SQL_RECENT_SEGMENTS_USER_HOUR_NEXT,
          binds: ['grp-alpha', 'alice', '2026-12-08T11:00:00Z', 'mac-1:b1', 60],
        },
        {
          name: 'Q2_ROLLUPS_ITEMS_EXCLUDED',
          sql: buildQ2RollupsItemsSql(2),
          binds: [
            'grp-alpha',
            'gemini',
            '2026-12-01T12:00:00Z',
            '2026-12-08T12:00:00Z',
            '2026-12-02T18:00:00Z',
            '2026-12-03T18:00:00Z',
          ],
        },
        {
          name: 'Q2_ROLLUPS_DAILY_EXCLUDED',
          sql: buildQ2RollupsDailySql(2),
          binds: [
            'grp-alpha',
            'gemini',
            '2026-12-01T12:00:00Z',
            '2026-12-08T12:00:00Z',
            '2026-12-02T18:00:00Z',
            '2026-12-03T18:00:00Z',
          ],
        },
        {
          name: 'GROUP_USAGE_VERSION',
          sql: SQL_GROUP_USAGE_VERSION,
          binds: ['grp-alpha'],
        },
        {
          name: 'GROUP_CAS_UPDATE',
          sql: `UPDATE groups SET usage_version = usage_version + 1, usage_write_token = ? WHERE group_id = ? AND usage_version = ?${DEVICE_ACTIVE_GUARD_SQL}`,
          binds: ['tok123', 'grp-alpha', 0, 'grp-alpha', 'mac-1', 'dev_tok_hash_a'],
        },
        {
          name: 'ROLLBACK_CLEANUP_ROLLUPS',
          sql: buildRollbackCleanupRollupsSql(2, GROUP_WRITE_TOKEN_GUARD_SQL),
          binds: ['grp-alpha', '2026-12-08T11:00:00Z', '2026-12-08T12:00:00Z', 'grp-alpha', 0, ''],
        },
        {
          name: 'ROLLBACK_DELETE_SEGMENTS',
          sql: buildRollbackDeleteSegmentsSql(2, GROUP_WRITE_TOKEN_GUARD_SQL),
          binds: [
            'grp-alpha',
            '2026-12-08T11:00:00Z',
            'mac-1:b1',
            '2026-12-08T12:00:00Z',
            'mac-1:b2',
            'grp-alpha',
            0,
            '',
          ],
        },
        {
          name: 'CRON_BUMP_USAGE_VERSION_IF_EXPIRED',
          sql: SQL_CRON_BUMP_USAGE_VERSION_IF_EXPIRED,
          binds: ['grp-alpha', 'grp-alpha', '2026-11-08T00:00:00Z'],
        },
        {
          name: 'GLOBAL_KV_GET',
          sql: SQL_GLOBAL_KV_GET,
          binds: ['cron_prune_cursor'],
        },
        {
          name: 'GLOBAL_KV_UPSERT',
          sql: SQL_GLOBAL_KV_UPSERT,
          binds: ['cron_prune_cursor', '{"last_group_id":"grp-alpha"}', nowIso],
          requireSearch: false,
        },
        {
          name: 'MEMBER_SEAT_COUNTS',
          sql: SQL_MEMBER_SEAT_COUNTS,
          binds: ['grp-alpha', 'alice'],
        },
        {
          name: 'ACTIVE_WEIGHTED_MEMBER_SUMMARY',
          sql: SQL_ACTIVE_WEIGHTED_MEMBER_SUMMARY,
          binds: ['grp-alpha', 'alice'],
        },
        {
          name: 'MEMBER_BATCH_DIAGNOSTIC',
          sql: SQL_MEMBER_BATCH_DIAGNOSTIC,
          binds: [
            'grp-alpha',
            'alice',
            'grp-alpha',
            'alice',
            'grp-alpha',
            'alice',
            'grp-alpha',
            'alice',
            'grp-alpha',
            'alice',
            'grp-alpha',
            'alice',
            'grp-alpha',
          ],
        },
        {
          name: 'SHARES_EQUAL_UPDATE',
          sql: SQL_SHARES_EQUAL_UPDATE,
          binds: ['grp-alpha'],
        },
        {
          name: 'SHARES_CUSTOM_ACTIVE_UPDATE',
          sql: `${SQL_SHARES_CUSTOM_ACTIVE_UPDATE}${sharesGuardSet.sql}`,
          binds: [0.5, 'grp-alpha', 'alice', ...(sharesGuardSet.binds as (string | number)[])],
        },
        {
          name: 'SHARES_CUSTOM_INACTIVE_UPDATE',
          sql: `${SQL_SHARES_CUSTOM_INACTIVE_UPDATE}${sharesGuardEmpty.sql}`,
          binds: ['grp-alpha', ...(sharesGuardEmpty.binds as (string | number)[])],
        },
        {
          name: 'RESOLVE_GROUP_ADMIN_USER_ID',
          sql: SQL_RESOLVE_GROUP_ADMIN_USER_ID,
          binds: ['grp-alpha'],
        },
        {
          name: 'FAMILY_SEAT_LIMIT_GUARD_MEMBER_SELECT',
          sql: `SELECT 1 FROM members WHERE group_id = ? AND user_id = ?${memberSeatGuard.sql}`,
          binds: ['grp-alpha', 'alice', ...(memberSeatGuard.binds as (string | number)[])],
        },
        {
          name: 'FAMILY_SEAT_LIMIT_GUARD_EXISTING_SEAT_SELECT',
          sql: `SELECT 1 FROM members WHERE group_id = ? AND user_id = ?${memberExistingSeatGuard.sql}`,
          binds: ['grp-alpha', 'alice', ...(memberExistingSeatGuard.binds as (string | number)[])],
        },
        {
          name: 'FAMILY_SEAT_LIMIT_GUARD_ADMIN_SELECT',
          sql: `SELECT 1 FROM members WHERE group_id = ? AND user_id = ?${adminSeatGuard.sql}`,
          binds: ['grp-alpha', 'alice', ...(adminSeatGuard.binds as (string | number)[])],
        },
        {
          name: 'SHARE_MODE_REACTIVATION_WEIGHT_UPDATE',
          sql: `UPDATE members SET share_weight = CASE WHEN status = 'active' AND share_weight > 0 THEN share_weight ELSE ${SQL_SHARE_MODE_REACTIVATION_WEIGHT_EXPR} END WHERE group_id = ? AND user_id = ?`,
          binds: ['grp-alpha', 0.25, 'grp-alpha', 'alice'],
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
        if (tc.requireSearch !== false) {
          expect(plan, `${tc.name} missing SEARCH:\n${tc.sql}\nPlan: ${plan}`).toContain('SEARCH');
        }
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
      ]);

      insertTestSegment(db, {
        groupId: 'grp-alpha',
        userId: 'alice',
        deviceId: 'mac-1',
        ingestedAt: nowIso,
        events: [
          {
            eventId: makeEventId(10),
            eventTs: '2026-12-08T11:30:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            inputTokens: 1000,
            outputTokens: 100,
            apiUsd: 10.0,
            quotaUsd: 10.0,
          },
        ],
      });
      insertTestSegment(db, {
        groupId: 'grp-beta',
        userId: 'alice',
        deviceId: 'mac-1',
        ingestedAt: nowIso,
        events: [
          {
            eventId: makeEventId(10),
            eventTs: '2026-12-08T11:30:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            inputTokens: 1000,
            outputTokens: 100,
            apiUsd: 99.0,
            quotaUsd: 99.0,
          },
        ],
      });

      // Multi-group isolation: same user_id & event_id in grp-alpha and grp-beta remain physically isolated
      const alphaSum = await queryUserDualWindowSum(
        db,
        'grp-alpha',
        'alice',
        'gemini',
        '2026-12-01T00:00:00Z',
        '2026-12-08T07:00:00Z',
      );
      expect(alphaSum.quota_usd_5h).toBeCloseTo(10.0, 6);

      const betaSum = await queryUserDualWindowSum(
        db,
        'grp-beta',
        'alice',
        'gemini',
        '2026-12-01T00:00:00Z',
        '2026-12-08T07:00:00Z',
      );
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
