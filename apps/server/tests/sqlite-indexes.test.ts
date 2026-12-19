import { describe, expect, it } from 'vitest';
import {
  buildActiveEmailExclusivityGuard,
  buildAnchorQuotaWindowUpdateSql,
  buildApplyMeasuredCapCycleSql,
  buildCalibrationCumulativeRollupsSql,
  buildCalibrationWindowRollupsSql,
  buildCalKvAnchorInsertSql,
  buildCalKvAnchorUpdateSql,
  buildCalKvCasUpdateSql,
  buildCapCycleDeleteUnfinalizedWithGuardSql,
  buildCapCycleStampFinalizedWithGuardSql,
  buildCapCycleUpsertWithGuardSql,
  buildCapPointUpsertWithGuardSql,
  buildConfigKvUpsertWithGuardSql,
  buildCycleHistoryCasInsertSql,
  buildCycleHistoryCasUpdateSql,
  buildDeleteLegacyCalKeysSql,
  buildGroupActiveWeightsSumSql,
  buildGroupRestoreEmailGuard,
  buildPersonEmailOwnershipGuard,
  buildPersonEmailsOwnerInSql,
  buildPoolDualWindowRollupsSql,
  buildQ1RollupsSql,
  buildQ2RollupsDailySql,
  buildQ2RollupsItemsSql,
  buildQ3RollupsUserSumSql,
  buildRecentSegmentsGroupByHoursSql,
  buildRecentSegmentsUserByHoursSql,
  buildRepriceRollupInsertSql,
  buildResetLiveCapCycleSql,
  buildRollbackCleanupRollupsSql,
  buildRollbackDeleteSegmentsSql,
  buildSegmentsByHoursSql,
  buildSelectUnpricedSegmentsByHoursSql,
  buildUserSegmentsByHoursSql,
  buildWindowCapUpdateSql,
  DELETE_ALL_BREAKDOWN_CACHE_SQL,
  DEVICE_ACTIVE_GUARD_SQL,
  GROUP_WRITE_TOKEN_GUARD_SQL,
  QUERY_GROUP_OBSERVED_MODELS_SQL,
  SQL_ACTIVE_EMAIL_CONFLICT,
  SQL_ACTIVE_GROUPS_WITH_UNPRICED,
  SQL_ALERT_KV_USER_RANGE,
  SQL_BACKFILL_SELECT_ADMIN,
  SQL_BACKFILL_SELECT_DEVICE,
  SQL_CAP_CYCLES_LATEST_BEFORE,
  SQL_CAP_CYCLES_LATEST_ONE,
  SQL_CAP_CYCLES_PREV_FINALIZED,
  SQL_CAP_CYCLES_RECENT,
  SQL_CAP_CYCLES_SINGLE,
  SQL_CAP_POINTS_FOR_CYCLE,
  SQL_CONFIG_KV_CAL4_ALL,
  SQL_CONFIG_KV_CAL4_RANGE,
  SQL_CONFIG_KV_CYCLE_HISTORY_7D,
  SQL_CONFIG_KV_INVALIDATE_ALL_CACHES,
  SQL_CONFIG_KV_INVALIDATE_STATE_AND_7D,
  SQL_CONFIG_KV_KEY_AND_STATE_VERSION,
  SQL_CONFIG_KV_STATE_AND_VERSION,
  SQL_CRON_BUMP_USAGE_VERSION_IF_EXPIRED,
  SQL_CRON_CYCLE_HISTORIES,
  SQL_CRON_EXPIRED_ENROLL_CODES,
  SQL_CRON_GROUPS_RETENTION,
  SQL_CRON_LEGACY_CAL_KEYS,
  SQL_CRON_PRUNE_CAP_CYCLES,
  SQL_CRON_PRUNE_CAP_POINTS,
  SQL_CRON_PRUNE_ROLLUPS,
  SQL_CRON_PRUNE_SEGMENTS,
  SQL_CRON_STALE_ALERTS,
  SQL_DEVICE_HAS_USAGE,
  SQL_DEVICE_HEARTBEAT_ONLY,
  SQL_DEVICE_HEARTBEAT_WITH_WATERMARK,
  SQL_EARLIEST_POOL_USAGE_HOUR,
  SQL_ENROLL_LOOKUP_BY_KEY,
  SQL_GLOBAL_KV_DELETE,
  SQL_GLOBAL_KV_GET,
  SQL_GLOBAL_KV_UPSERT,
  SQL_GROUP_DEVICES_COVERAGE,
  SQL_GROUP_FIRST_ACTIVE,
  SQL_GROUP_MEMBER_DISPLAY_NAMES,
  SQL_LATEST_POOL_USAGE_HOUR,
  SQL_GROUP_MEMBERS_COVERAGE,
  SQL_GROUP_MEMBERS_FOR_PROFILE,
  SQL_GROUP_MEMBERS_WITH_PERSON,
  SQL_GROUP_RESTORE_EMAIL_CONFLICT,
  SQL_GROUP_SUMMARY_BY_ID,
  SQL_GROUP_UNPRICED_HOURS_MODELS,
  SQL_GROUP_USAGE_VERSION,
  SQL_GROUPS_LIST_OPERATOR_ACTIVE,
  SQL_GROUPS_LIST_OPERATOR_ALL,
  SQL_HAS_USAGE_AFTER_ROLLUPS,
  SQL_HAS_USAGE_AFTER_SEGMENTS,
  SQL_MEMBER_BY_GROUP_PERSON_ACTIVE,
  SQL_MEMBER_HAS_DEVICE,
  SQL_MEMBER_HAS_ROLLUP_USAGE,
  SQL_MEMBER_HAS_USAGE,
  SQL_MEMBER_PROFILE_STATUS,
  SQL_MEMBER_WITH_PERSON_SINGLE,
  SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON,
  SQL_PERSON_ACTIVE_GROUP_IDS,
  SQL_PERSON_ACTIVE_MEMBER_SESSIONS,
  SQL_PERSON_ALL_SEATS,
  SQL_PERSON_BY_ID,
  SQL_PERSON_DELETE_REMOVED_SEATS,
  SQL_PERSON_EMAIL_OWNER,
  SQL_PERSON_EMAILS_BY_PERSON,
  SQL_PERSON_NON_REMOVED_MEMBERSHIPS,
  SQL_PERSON_REMOVED_SEAT_HAS_DEVICE,
  SQL_PERSON_REMOVED_SEAT_HAS_ROLLUP_USAGE,
  SQL_PERSON_REMOVED_SEAT_HAS_USAGE,
  SQL_PERSON_SELF_PREFS,
  SQL_PERSON_SELF_RENAME,
  SQL_PERSON_WEB_TOKEN_LOOKUP,
  SQL_PERSONS_ALL_EMAILS,
  SQL_PERSONS_ALL_NON_REMOVED_MEMBERSHIPS,
  SQL_PERSONS_LIST,
  SQL_Q2_ROLLUPS_DAILY,
  SQL_Q2_ROLLUPS_ITEMS,
  SQL_Q5_AUTH_DEVICE,
  SQL_Q6_AUTH_WEB_SESSION,
  SQL_Q7_ACTIVE_DEVICES_HEALTH,
  SQL_Q8_QUOTA_WINDOW_SINGLE,
  SQL_Q9_CONFIG_KV_GET,
  SQL_Q11_CRON_EXPIRED_SESSIONS,
  SQL_RECENT_POOL_HOURS,
  SQL_RECENT_POOL_USER_HOURS,
  SQL_RECENT_SEGMENTS_GROUP_FIRST,
  SQL_RECENT_SEGMENTS_GROUP_HOUR_NEXT,
  SQL_RECENT_SEGMENTS_GROUP_NEXT,
  SQL_RECENT_SEGMENTS_USER_FIRST,
  SQL_RECENT_SEGMENTS_USER_HOUR_NEXT,
  SQL_RECENT_SEGMENTS_USER_NEXT,
  SQL_REPRICE_ROLLUP_UPDATE_GUARDED,
  SQL_RESOLVE_GROUP_ADMIN_PROFILE,
  SQL_UPDATE_SEGMENT_EVENTS_JSON_GUARDED,
  SQL_WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS,
  SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS,
  SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP,
  SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP_USER,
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
  it('enforces exactly 13 tables (WITHOUT ROWID usage_segments, usage_rollups, cap_cycles, cap_points), 0 triggers, and all required secondary indexes from 0001_initial.sql + 0002_calibration.sql', () => {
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
        'cap_cycles',
        'cap_points',
        'config_kv',
        'devices',
        'global_kv',
        'groups',
        'members',
        'person_emails',
        'persons',
        'quota_windows',
        'usage_rollups',
        'usage_segments',
        'web_sessions',
      ]);

      const triggers = db.sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`)
        .all();
      expect(triggers).toHaveLength(0);

      // Verify migration 0002_calibration.sql added nullable cap_rel_sd column on quota_windows
      const qwCols = (
        db.sqlite.prepare(`PRAGMA table_info(quota_windows)`).all() as Array<{
          name: string;
          type: string;
          notnull: number;
        }>
      ).map((c) => ({ name: c.name, type: c.type, notnull: c.notnull }));
      expect(qwCols).toContainEqual({ name: 'cap_rel_sd', type: 'REAL', notnull: 0 });

      // Verify cap_cycles and cap_points are WITHOUT ROWID
      const withoutRowidTables = db.sqlite
        .prepare(
          `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('cap_cycles', 'cap_points') ORDER BY name`,
        )
        .all() as Array<{ name: string; sql: string }>;
      expect(withoutRowidTables).toHaveLength(2);
      for (const tbl of withoutRowidTables) {
        expect(tbl.sql.toUpperCase()).toContain('WITHOUT ROWID');
      }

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
        'idx_members_email',
        'idx_members_group_email',
        'idx_members_group_person',
        'idx_members_person_status',
        'idx_person_emails_person',
        'idx_persons_list',
        'idx_segments_group_backfill',
        'idx_segments_group_device_hour',
        'idx_segments_group_user_hour',
        'idx_web_sessions_expires',
        'idx_web_sessions_person',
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
            `INSERT INTO persons (person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json, created_at, updated_at)
             VALUES ('per_alice', 'Alice', 0, 1, 'web_tok_hash_a', '{}', ?, ?)`,
          )
          .bind(nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO person_emails (email, person_id, created_at)
             VALUES ('alice-a@example.com', 'per_alice', ?),
                    ('alice-b@example.com', 'per_alice', ?)`,
          )
          .bind(nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO members (group_id, user_id, person_id, display_name, google_email, role, status, share_weight, joined_at, created_at)
             VALUES ('grp-alpha', 'alice', 'per_alice', 'Alice', 'alice-a@example.com', 'admin', 'active', 0.5, ?, ?),
                    ('grp-beta', 'alice', 'per_alice', 'Alice', 'alice-b@example.com', 'member', 'active', 1.0, ?, ?)`,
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
            `INSERT INTO web_sessions (session_hash, person_id, group_id, user_id, auth_method, credential_hash, expires_at, created_at)
             VALUES ('sess_hash_a', 'per_alice', 'grp-beta', 'alice', 'member_link', 'web_tok_hash_a', '2026-12-15T12:00:00Z', ?)`,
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
      const activeEmailGuard = buildActiveEmailExclusivityGuard(
        'alice-a@example.com',
        'grp-alpha',
        'alice',
      );
      const emailOwnerGuard = buildPersonEmailOwnershipGuard('alice-a@example.com', 'per_alice');
      const restoreEmailGuard = buildGroupRestoreEmailGuard('grp-alpha');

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
          name: 'Q4_CAL_CUMULATIVE_ROLLUPS',
          sql: buildCalibrationCumulativeRollupsSql(2),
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
          name: 'Q4B_CAL_WINDOW_ROLLUPS',
          sql: buildCalibrationWindowRollupsSql(3),
          binds: [
            '2026-12-08T09:00:00Z',
            '2026-12-08T09:00:00Z',
            '2026-12-08T11:00:00Z',
            '2026-12-08T09:00:00Z',
            '2026-12-08T12:00:00Z',
            'grp-alpha',
            'gemini',
            '2026-12-08T08:00:00Z',
            '2026-12-08T12:00:00Z',
            '2026-12-08T08:00:00Z',
            '2026-12-08T09:00:00Z',
            '2026-12-08T12:00:00Z',
          ],
        },
        {
          name: 'Q7B_GROUP_MEMBERS_COVERAGE',
          sql: SQL_GROUP_MEMBERS_COVERAGE,
          binds: ['grp-alpha'],
        },
        {
          name: 'Q7C_GROUP_DEVICES_COVERAGE',
          sql: SQL_GROUP_DEVICES_COVERAGE,
          binds: ['grp-alpha'],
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
          binds: ['grp-alpha', 'breakdown_cache:c0'],
        },
        {
          name: 'CONFIG_KV_CAL4_RANGE',
          sql: SQL_CONFIG_KV_CAL4_RANGE,
          binds: ['grp-alpha'],
        },
        {
          name: 'CONFIG_KV_CYCLE_HISTORY_7D',
          sql: SQL_CONFIG_KV_CYCLE_HISTORY_7D,
          binds: ['grp-alpha'],
        },
        {
          name: 'LATEST_POOL_USAGE_HOUR',
          sql: SQL_LATEST_POOL_USAGE_HOUR,
          binds: ['grp-alpha', 'gemini'],
        },
        {
          name: 'CAP_CYCLES_PREV_FINALIZED',
          sql: SQL_CAP_CYCLES_PREV_FINALIZED,
          binds: ['grp-alpha', 'gemini', '7d', '2026-12-08T00:00:00Z'],
        },
        {
          name: 'CAP_CYCLES_LATEST_BEFORE',
          sql: SQL_CAP_CYCLES_LATEST_BEFORE,
          binds: ['grp-alpha', 'gemini', '7d', '2026-12-08T00:00:00Z'],
        },
        {
          name: 'CAP_CYCLES_SINGLE',
          sql: SQL_CAP_CYCLES_SINGLE,
          binds: ['grp-alpha', 'gemini', '7d', '2026-12-01T00:00:00Z'],
        },
        {
          name: 'CAP_CYCLES_LATEST_ONE',
          sql: SQL_CAP_CYCLES_LATEST_ONE,
          binds: ['grp-alpha', 'gemini', '7d'],
        },
        {
          name: 'CAP_CYCLES_RECENT',
          sql: SQL_CAP_CYCLES_RECENT,
          binds: ['grp-alpha', 'gemini', '7d'],
        },
        {
          name: 'CAP_POINTS_FOR_CYCLE',
          sql: SQL_CAP_POINTS_FOR_CYCLE,
          binds: ['grp-alpha', 'gemini', '7d', '2026-12-01T00:00:00Z'],
        },
        {
          name: 'CRON_PRUNE_CAP_POINTS',
          sql: SQL_CRON_PRUNE_CAP_POINTS,
          binds: ['grp-alpha', '7d', '2026-10-01T00:00:00Z'],
        },
        {
          name: 'CRON_PRUNE_CAP_CYCLES',
          sql: SQL_CRON_PRUNE_CAP_CYCLES,
          binds: ['grp-alpha', '7d', '2025-10-01T00:00:00Z'],
        },
        {
          name: 'CAP_CYCLE_UPSERT_WITH_GUARD',
          sql: buildCapCycleUpsertWithGuardSql(
            ` AND EXISTS (SELECT 1 FROM config_kv WHERE group_id = ? AND key = ? AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?)`,
          ),
          binds: [
            'gemini',
            '7d',
            '2026-12-01T00:00:00Z',
            '2026-12-08T00:00:00Z',
            '2026-12-01T01:00:00Z',
            0,
            2400,
            0.5,
            'preset',
            2400,
            0.1,
            100,
            4.2,
            0,
            0,
            nowIso,
            nowIso,
            'grp-alpha',
            'grp-alpha',
            'cal3:gemini:7d',
            0,
          ],
        },
        {
          name: 'CAP_CYCLE_STAMP_FINALIZED_WITH_GUARD',
          sql: buildCapCycleStampFinalizedWithGuardSql(
            ` AND EXISTS (SELECT 1 FROM config_kv WHERE group_id = ? AND key = ? AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?)`,
          ),
          binds: [
            '2026-12-08T00:00:00Z',
            nowIso,
            nowIso,
            'grp-alpha',
            'gemini',
            '7d',
            '2026-12-01T00:00:00Z',
            'grp-alpha',
            'cal3:gemini:7d',
            0,
          ],
        },
        {
          name: 'CAP_POINT_UPSERT_WITH_GUARD',
          sql: buildCapPointUpsertWithGuardSql(
            ` AND EXISTS (SELECT 1 FROM config_kv WHERE group_id = ? AND key = ? AND COALESCE(CAST(json_extract(value_json, '$.rev') AS INTEGER), 0) = ?)`,
          ),
          binds: [
            'gemini',
            '7d',
            '2026-12-01T00:00:00Z',
            '2026-12-01T02:00:00Z',
            2400,
            0.1,
            4.2,
            4.2,
            100,
            0,
            0,
            0,
            0,
            'grp-alpha',
            'grp-alpha',
            'cal3:gemini:7d',
            0,
          ],
        },
        {
          name: 'CRON_LEGACY_CAL_KEYS',
          sql: SQL_CRON_LEGACY_CAL_KEYS,
          binds: [],
        },
        {
          name: 'CRON_CYCLE_HISTORIES',
          sql: SQL_CRON_CYCLE_HISTORIES,
          binds: [],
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
          name: 'PERSON_BY_ID',
          sql: SQL_PERSON_BY_ID,
          binds: ['per_alice'],
        },
        {
          name: 'PERSON_WEB_TOKEN_LOOKUP',
          sql: SQL_PERSON_WEB_TOKEN_LOOKUP,
          binds: ['web_tok_hash_a'],
        },
        {
          name: 'PERSON_ACTIVE_MEMBER_SESSIONS',
          sql: SQL_PERSON_ACTIVE_MEMBER_SESSIONS,
          binds: ['per_alice'],
        },
        {
          name: 'PERSON_ACTIVE_GROUP_IDS',
          sql: SQL_PERSON_ACTIVE_GROUP_IDS,
          binds: ['per_alice'],
        },
        {
          name: 'PERSON_ALL_SEATS',
          sql: SQL_PERSON_ALL_SEATS,
          binds: ['per_alice'],
        },
        {
          name: 'PERSONS_LIST',
          sql: SQL_PERSONS_LIST,
          binds: [],
        },
        {
          name: 'PERSONS_ALL_EMAILS',
          sql: SQL_PERSONS_ALL_EMAILS,
          binds: [],
        },
        {
          name: 'PERSONS_ALL_NON_REMOVED_MEMBERSHIPS',
          sql: SQL_PERSONS_ALL_NON_REMOVED_MEMBERSHIPS,
          binds: [],
        },
        {
          name: 'PERSON_EMAILS_BY_PERSON',
          sql: SQL_PERSON_EMAILS_BY_PERSON,
          binds: ['per_alice'],
        },
        {
          name: 'PERSON_NON_REMOVED_MEMBERSHIPS',
          sql: SQL_PERSON_NON_REMOVED_MEMBERSHIPS,
          binds: ['per_alice'],
        },
        {
          name: 'GROUP_ACTIVE_WEIGHTS_SUM',
          sql: buildGroupActiveWeightsSumSql(2),
          binds: ['grp-alpha', 'grp-beta'],
        },
        {
          name: 'PERSON_EMAIL_OWNER',
          sql: SQL_PERSON_EMAIL_OWNER,
          binds: ['alice-a@example.com'],
        },
        {
          name: 'PERSON_EMAILS_OWNER_IN',
          sql: buildPersonEmailsOwnerInSql(2),
          binds: ['alice-a@example.com', 'alice-b@example.com'],
        },
        {
          name: 'ACTIVE_EMAIL_CONFLICT',
          sql: SQL_ACTIVE_EMAIL_CONFLICT,
          binds: ['alice-a@example.com', 'grp-alpha', 'alice'],
        },
        {
          name: 'GROUP_RESTORE_EMAIL_CONFLICT',
          sql: SQL_GROUP_RESTORE_EMAIL_CONFLICT,
          binds: ['grp-alpha', 'grp-alpha'],
        },
        {
          name: 'ACTIVE_EMAIL_EXCLUSIVITY_GUARD',
          sql: `SELECT 1 FROM groups WHERE group_id = ?${activeEmailGuard.sql}`,
          binds: ['grp-alpha', ...(activeEmailGuard.binds as (string | number)[])],
        },
        {
          name: 'PERSON_EMAIL_OWNERSHIP_GUARD',
          sql: `SELECT 1 FROM persons WHERE person_id = ?${emailOwnerGuard.sql}`,
          binds: ['per_alice', ...(emailOwnerGuard.binds as (string | number)[])],
        },
        {
          name: 'GROUP_RESTORE_EMAIL_GUARD',
          sql: `UPDATE groups SET status = 'active' WHERE group_id = ?${restoreEmailGuard.sql}`,
          binds: ['grp-alpha', ...(restoreEmailGuard.binds as (string | number)[])],
        },
        {
          name: 'GROUP_MEMBERS_WITH_PERSON',
          sql: SQL_GROUP_MEMBERS_WITH_PERSON,
          binds: ['grp-alpha'],
        },
        {
          name: 'MEMBER_WITH_PERSON_SINGLE',
          sql: SQL_MEMBER_WITH_PERSON_SINGLE,
          binds: ['grp-alpha', 'alice'],
        },
        {
          name: 'MEMBER_BY_GROUP_PERSON_ACTIVE',
          sql: SQL_MEMBER_BY_GROUP_PERSON_ACTIVE,
          binds: ['grp-alpha', 'per_alice'],
        },
        {
          name: 'MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON',
          sql: SQL_MEMBERS_MIRROR_DISPLAY_NAME_BY_PERSON,
          binds: ['Alice Renamed', 'per_alice'],
        },
        {
          name: 'WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS',
          sql: SQL_WEB_SESSIONS_DELETE_PERSON_MEMBER_LINKS,
          binds: ['per_alice'],
        },
        {
          name: 'WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS',
          sql: SQL_WEB_SESSIONS_DELETE_PERSON_IF_NO_ACTIVE_LINKS,
          binds: ['per_alice', 'per_alice'],
        },
        {
          name: 'WEB_SESSIONS_UNBIND_OPERATOR_GROUP',
          sql: SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP,
          binds: ['grp-alpha'],
        },
        {
          name: 'WEB_SESSIONS_UNBIND_OPERATOR_GROUP_USER',
          sql: SQL_WEB_SESSIONS_UNBIND_OPERATOR_GROUP_USER,
          binds: ['grp-alpha', 'alice'],
        },
        {
          name: 'MEMBER_HAS_ROLLUP_USAGE',
          sql: SQL_MEMBER_HAS_ROLLUP_USAGE,
          binds: ['grp-alpha', 'alice'],
        },
        {
          name: 'MEMBER_HAS_DEVICE',
          sql: SQL_MEMBER_HAS_DEVICE,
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
        {
          name: 'PERSON_REMOVED_SEAT_HAS_USAGE',
          sql: SQL_PERSON_REMOVED_SEAT_HAS_USAGE,
          binds: ['per_alice'],
        },
        {
          name: 'PERSON_REMOVED_SEAT_HAS_ROLLUP_USAGE',
          sql: SQL_PERSON_REMOVED_SEAT_HAS_ROLLUP_USAGE,
          binds: ['per_alice'],
        },
        {
          name: 'PERSON_REMOVED_SEAT_HAS_DEVICE',
          sql: SQL_PERSON_REMOVED_SEAT_HAS_DEVICE,
          binds: ['per_alice'],
        },
        {
          name: 'PERSON_DELETE_REMOVED_SEATS',
          sql: SQL_PERSON_DELETE_REMOVED_SEATS,
          binds: ['per_alice'],
        },
        { name: 'DEVICE_HAS_USAGE', sql: SQL_DEVICE_HAS_USAGE, binds: ['grp-alpha', 'mac-1'] },
        {
          name: 'CONFIG_KV_INVALIDATE_ALL_CACHES',
          sql: SQL_CONFIG_KV_INVALIDATE_ALL_CACHES,
          binds: ['grp-alpha'],
        },
        {
          name: 'DELETE_ALL_BREAKDOWN_CACHE',
          sql: DELETE_ALL_BREAKDOWN_CACHE_SQL,
          binds: [],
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
          name: 'RECENT_POOL_HOURS',
          sql: SQL_RECENT_POOL_HOURS,
          binds: ['grp-alpha', '3p', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z', 200],
        },
        {
          name: 'RECENT_POOL_USER_HOURS',
          sql: SQL_RECENT_POOL_USER_HOURS,
          binds: ['grp-alpha', '3p', '2026-12-01T12:00:00Z', '2026-12-08T12:00:00Z', 'alice', 200],
        },
        {
          name: 'RECENT_SEGMENTS_GROUP_BY_HOURS',
          sql: buildRecentSegmentsGroupByHoursSql(2),
          binds: ['grp-alpha', '2026-12-08T11:00:00Z', '2026-12-08T10:00:00Z', 32],
        },
        {
          name: 'RECENT_SEGMENTS_USER_BY_HOURS',
          sql: buildRecentSegmentsUserByHoursSql(2),
          binds: ['grp-alpha', 'alice', '2026-12-08T11:00:00Z', '2026-12-08T10:00:00Z', 32],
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
        {
          name: 'EARLIEST_POOL_USAGE_HOUR',
          sql: SQL_EARLIEST_POOL_USAGE_HOUR,
          binds: ['grp-alpha', 'gemini'],
        },
        {
          name: 'GROUP_MEMBERS_FOR_PROFILE',
          sql: SQL_GROUP_MEMBERS_FOR_PROFILE,
          binds: ['grp-alpha'],
        },
        {
          name: 'MEMBER_PROFILE_STATUS',
          sql: SQL_MEMBER_PROFILE_STATUS,
          binds: ['grp-alpha', 'alice'],
        },
        {
          name: 'RESOLVE_GROUP_ADMIN_PROFILE',
          sql: SQL_RESOLVE_GROUP_ADMIN_PROFILE,
          binds: ['grp-alpha'],
        },
        {
          name: 'PERSON_SELF_RENAME',
          sql: SQL_PERSON_SELF_RENAME,
          binds: ['Alice Renamed', nowIso, 'per_alice', 'grp-alpha', 'alice'],
        },
        {
          name: 'PERSON_SELF_PREFS',
          sql: SQL_PERSON_SELF_PREFS,
          binds: ['{"theme":"dark"}', nowIso, 'per_alice', 'grp-alpha', 'alice'],
        },
        {
          name: 'CONFIG_KV_UPSERT_WITH_GUARD',
          sql: buildConfigKvUpsertWithGuardSql(
            ` AND EXISTS (SELECT 1 FROM quota_windows WHERE group_id = ? AND pool_id = ? AND window_type = ?)`,
          ),
          binds: [
            'cycle_history_7d',
            '{"version":1}',
            nowIso,
            'grp-alpha',
            'grp-alpha',
            'gemini',
            '7d',
          ],
        },
        {
          name: 'CYCLE_HISTORY_CAS_UPDATE',
          sql: buildCycleHistoryCasUpdateSql(DEVICE_ACTIVE_GUARD_SQL),
          binds: [
            '{"version":1}',
            nowIso,
            'grp-alpha',
            0,
            'grp-alpha',
            'gemini',
            nowIso,
            'grp-alpha',
            'mac-1',
            'dev_tok_hash_a',
          ],
        },
        {
          name: 'CYCLE_HISTORY_CAS_INSERT',
          sql: buildCycleHistoryCasInsertSql(DEVICE_ACTIVE_GUARD_SQL),
          binds: [
            '{"version":1}',
            nowIso,
            'grp-alpha',
            'gemini',
            nowIso,
            'grp-alpha',
            'mac-1',
            'dev_tok_hash_a',
          ],
        },
        {
          name: 'DEVICE_HEARTBEAT_WITH_WATERMARK',
          sql: SQL_DEVICE_HEARTBEAT_WITH_WATERMARK,
          binds: [nowIso, nowIso, nowIso, 'grp-alpha', 'mac-1', 'dev_tok_hash_a'],
        },
        {
          name: 'DEVICE_HEARTBEAT_ONLY',
          sql: SQL_DEVICE_HEARTBEAT_ONLY,
          binds: [nowIso, 'grp-alpha', 'mac-1', 'dev_tok_hash_a'],
        },
        {
          name: 'ANCHOR_QUOTA_WINDOW_UPDATE',
          sql: buildAnchorQuotaWindowUpdateSql(DEVICE_ACTIVE_GUARD_SQL),
          binds: [
            80,
            '2026-12-14T00:00:00Z',
            '2026-12-07T00:00:00Z',
            't3_cache',
            nowIso,
            nowIso,
            'grp-alpha',
            'gemini',
            '7d',
            nowIso,
            'grp-alpha',
            'mac-1',
            'dev_tok_hash_a',
          ],
        },
        {
          name: 'CAL_KV_ANCHOR_UPDATE',
          sql: buildCalKvAnchorUpdateSql(DEVICE_ACTIVE_GUARD_SQL),
          binds: [
            '{"version":4,"rev":1}',
            nowIso,
            'grp-alpha',
            'cal4:gemini:7d',
            0,
            'grp-alpha',
            'gemini',
            '7d',
            nowIso,
            'grp-alpha',
            'mac-1',
            'dev_tok_hash_a',
          ],
        },
        {
          name: 'CAL_KV_ANCHOR_INSERT',
          sql: buildCalKvAnchorInsertSql(DEVICE_ACTIVE_GUARD_SQL),
          binds: [
            'cal4:gemini:7d',
            '{"version":4,"rev":1}',
            nowIso,
            'grp-alpha',
            'gemini',
            '7d',
            nowIso,
            'grp-alpha',
            'mac-1',
            'dev_tok_hash_a',
          ],
        },
        {
          name: 'WINDOW_CAP_UPDATE',
          sql: buildWindowCapUpdateSql('', true),
          binds: [2500, 'auto_median', nowIso, 'grp-alpha', 'gemini', '7d'],
        },
        {
          name: 'CAL_KV_CAS_UPDATE',
          sql: buildCalKvCasUpdateSql(''),
          binds: ['{"version":4,"rev":2}', nowIso, 'grp-alpha', 'cal4:gemini:7d', 1],
        },
        {
          name: 'DELETE_LEGACY_CAL_KEYS',
          sql: buildDeleteLegacyCalKeysSql(''),
          binds: ['grp-alpha', 'cal3:gemini:7d', 'cal2:gemini:7d', 'cal:gemini:7d'],
        },
        {
          name: 'RESET_LIVE_CAP_CYCLE',
          sql: buildResetLiveCapCycleSql(''),
          binds: [2400, 0.01, nowIso, 'grp-alpha', 'gemini', '2026-12-07T00:00:00Z'],
        },
        {
          name: 'APPLY_MEASURED_CAP_CYCLE',
          sql: buildApplyMeasuredCapCycleSql(''),
          binds: [1800, 540, 30, nowIso, 'grp-alpha', 'gemini', '2026-12-07T00:00:00Z'],
        },
        {
          name: 'DELETE_UNFINALIZED_CAP_CYCLE',
          sql: buildCapCycleDeleteUnfinalizedWithGuardSql(''),
          binds: ['grp-alpha', 'gemini', '2026-12-07T00:00:00Z'],
        },
        {
          name: 'CONFIG_KV_CAL4_ALL',
          sql: SQL_CONFIG_KV_CAL4_ALL,
          binds: ['grp-alpha'],
        },
        {
          name: 'GLOBAL_KV_DELETE',
          sql: SQL_GLOBAL_KV_DELETE,
          binds: ['cron_prune_cursor'],
        },
        {
          name: 'GROUP_SUMMARY_BY_ID',
          sql: SQL_GROUP_SUMMARY_BY_ID,
          binds: ['grp-alpha'],
        },
        {
          name: 'GROUP_OBSERVED_MODELS',
          sql: QUERY_GROUP_OBSERVED_MODELS_SQL,
          binds: ['grp-alpha', '2026-11-08T12:00:00Z'],
        },
        {
          name: 'ACTIVE_GROUPS_WITH_UNPRICED',
          sql: SQL_ACTIVE_GROUPS_WITH_UNPRICED,
          binds: ['2026-11-08T12:00:00Z'],
        },
        {
          name: 'GROUP_UNPRICED_HOURS_MODELS',
          sql: SQL_GROUP_UNPRICED_HOURS_MODELS,
          binds: ['grp-alpha', '2026-11-08T12:00:00Z'],
        },
        {
          name: 'SELECT_UNPRICED_SEGMENTS_BY_HOURS',
          sql: buildSelectUnpricedSegmentsByHoursSql(2),
          binds: ['grp-alpha', '2026-12-08T11:00:00Z', '2026-12-08T10:00:00Z', 40],
        },
        {
          name: 'UPDATE_SEGMENT_EVENTS_JSON_GUARDED',
          sql: SQL_UPDATE_SEGMENT_EVENTS_JSON_GUARDED,
          binds: ['[]', 'grp-alpha', '2026-12-08T11:00:00Z', 'mac-1:b1', 'grp-alpha', 0, ''],
        },
        {
          name: 'REPRICE_ROLLUP_UPDATE_GUARDED',
          sql: SQL_REPRICE_ROLLUP_UPDATE_GUARDED,
          binds: [
            0,
            0,
            0,
            0,
            500,
            500,
            0,
            -1,
            nowIso,
            'grp-alpha',
            'gemini',
            '2026-12-08T11:00:00Z',
            'alice',
            't3-code',
            'gemini-4-neon',
            'grp-alpha',
            0,
            '',
          ],
        },
        {
          name: 'REPRICE_ROLLUP_INSERT_GUARDED',
          sql: buildRepriceRollupInsertSql(2),
          binds: [
            'gemini',
            '2026-12-08T11:00:00Z',
            'alice',
            't3-code',
            'gemini-helium',
            1000,
            0,
            0,
            200,
            5000,
            5000,
            1,
            0,
            nowIso,
            'grp-alpha',
            0,
            '',
            '3p',
            '2026-12-08T11:00:00Z',
            'alice',
            't3-code',
            'claude-opus-5-5',
            1000,
            0,
            0,
            200,
            8000,
            8000,
            1,
            0,
            nowIso,
            'grp-alpha',
            0,
            '',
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
            `INSERT INTO persons (person_id, display_name, is_operator, name_customized, web_token_hash, prefs_json, created_at, updated_at)
             VALUES ('per_alice', 'Alice', 0, 1, 'web_a', '{}', ?, ?)`,
          )
          .bind(nowIso, nowIso),
        db
          .prepare(
            `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
             VALUES ('grp-alpha', 'alice', 'per_alice', 'Alice A', 'admin', 'active', 1.0, ?, ?),
                    ('grp-beta', 'alice', 'per_alice', 'Alice B', 'member', 'active', 1.0, ?, ?)`,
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
