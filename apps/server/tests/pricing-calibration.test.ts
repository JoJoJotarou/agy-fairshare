import { describe, expect, it } from 'vitest';
import {
  applyCalibrationSample,
  detectWindowRollover,
  emptyCalibrationState,
  isSpuriousIdleReset,
  processAnchorForWindow,
} from '../src/calibration.js';
import { createDefaultGroupConfig, DEFAULT_MODEL_RATES, toUtcIso } from '../src/defaults.js';
import { priceUsageEvent, stripEffortSuffix, validateModelRates } from '../src/pricing.js';
import { buildInitGroupStatements } from '../src/state.js';
import { createTestD1 } from './d1Mock.js';
import { insertTestSegment } from './test-helpers.js';

describe('pricing: dual-track USD, Carbon 3.0x, suffix stripping, BYOM ignore, fallback', () => {
  it('applies Carbon 3.0x quota_multiplier after stripping effort suffix', () => {
    const res = priceUsageEvent(
      'GEMINI-4-CARBON-HIGH',
      {
        input_tokens: 1_000_000,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        output_tokens: 1_000_000,
      },
      DEFAULT_MODEL_RATES,
    );

    expect(res.ignored).toBe(false);
    if (!res.ignored) {
      expect(res.canonical_model).toBe('gemini-4-carbon');
      expect(res.pool_id).toBe('gemini');
      expect(res.is_unpriced).toBe(0);
      expect(res.api_usd).toBeCloseTo(24.0, 6); // $4 + $20
      expect(res.quota_multiplier).toBe(3.0);
      expect(res.quota_usd).toBeCloseTo(72.0, 6); // 3.0x
    }
  });

  it('strips effort suffixes without stripping -orchestrator and resolves longest alias first', () => {
    expect(
      stripEffortSuffix('gemini-pro-orchestrator', DEFAULT_MODEL_RATES.effort_suffix_regex),
    ).toBe('gemini-pro-orchestrator');
    expect(
      stripEffortSuffix(
        'gemini-pro-orchestrator-neon-thinking',
        DEFAULT_MODEL_RATES.effort_suffix_regex,
      ),
    ).toBe('gemini-pro-orchestrator-neon');

    const neon = priceUsageEvent(
      'gemini-pro-orchestrator-neon-high',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(neon.ignored).toBe(false);
    if (!neon.ignored) {
      expect(neon.canonical_model).toBe('gemini-4-neon');
      expect(neon.quota_multiplier).toBe(1.0);
      expect(neon.api_usd).toBeCloseTo(3.0, 6);
    }

    const orchCarbon = priceUsageEvent(
      'gemini-pro-orchestrator-max',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(orchCarbon.ignored).toBe(false);
    if (!orchCarbon.ignored) {
      expect(orchCarbon.canonical_model).toBe('gemini-4-carbon');
      expect(orchCarbon.quota_multiplier).toBe(3.0);
      expect(orchCarbon.quota_usd).toBeCloseTo(12.0, 6);
    }

    const flashWorker = priceUsageEvent(
      'gemini-flash-worker-agy',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(flashWorker.ignored).toBe(false);
    if (!flashWorker.ignored) {
      expect(flashWorker.canonical_model).toBe('gemini-4-hydrogen');
      expect(flashWorker.pool_id).toBe('gemini');
      expect(flashWorker.is_unpriced).toBe(0);
      expect(flashWorker.api_usd).toBeCloseTo(1.5, 6);
    }

    const hydrogenOrch = priceUsageEvent(
      'gemini-4-hydrogen-orchestrator-high',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(hydrogenOrch.ignored).toBe(false);
    if (!hydrogenOrch.ignored) {
      expect(hydrogenOrch.canonical_model).toBe('gemini-4-hydrogen');
      expect(hydrogenOrch.pool_id).toBe('gemini');
      expect(hydrogenOrch.is_unpriced).toBe(0);
      expect(hydrogenOrch.api_usd).toBeCloseTo(1.5, 6);
    }
  });

  it('ignores *byom* case-insensitively', () => {
    const r1 = priceUsageEvent(
      'my-BYOM-gpt5',
      { input_tokens: 5000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 500 },
      DEFAULT_MODEL_RATES,
    );
    expect(r1.ignored).toBe(true);
  });

  it('routes Claude to 3p pool with cache_creation tokens and flags unknown models as is_unpriced=1', () => {
    const claude = priceUsageEvent(
      'claude-opus-5-5-thinking',
      {
        input_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 1_000_000,
        output_tokens: 0,
      },
      DEFAULT_MODEL_RATES,
    );
    expect(claude.ignored).toBe(false);
    if (!claude.ignored) {
      expect(claude.pool_id).toBe('3p');
      expect(claude.api_usd).toBeCloseTo(5.0, 6);
      expect(claude.is_unpriced).toBe(0);
    }

    const unknown = priceUsageEvent(
      'future-model-9000-high',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      DEFAULT_MODEL_RATES,
    );
    expect(unknown.ignored).toBe(false);
    if (!unknown.ignored) {
      expect(unknown.is_unpriced).toBe(1);
      expect(unknown.pool_id).toBe('gemini');
      expect(unknown.api_usd).toBeCloseTo(2.0, 6);
    }
  });

  it('normalizes model/alias keys, rejects dangling aliases & ReDoS patterns, and prefers longer model prefix', () => {
    const ok = validateModelRates({
      ...DEFAULT_MODEL_RATES,
      models: { 'Gemini-Custom': DEFAULT_MODEL_RATES.fallback_rate },
      aliases: { 'Custom-Alias': 'GEMINI-CUSTOM' },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(Object.hasOwn(ok.value.models, 'gemini-custom')).toBe(true);
      expect(ok.value.aliases['custom-alias']).toBe('gemini-custom');
    }

    expect(
      validateModelRates({ ...DEFAULT_MODEL_RATES, aliases: { ghost: 'nonexistent-model' } }).ok,
    ).toBe(false);
    // S-P0-1: Reject ReDoS patterns (nested quantifiers, quantified alternations, {n} repetitions, backreferences)
    for (const badRe of ['-(a+)+$', '(a|a)*b', '(.*a){10}$', '-(a)\\1$']) {
      expect(
        validateModelRates({ ...DEFAULT_MODEL_RATES, effort_suffix_regex: badRe }).ok,
        badRe,
      ).toBe(false);
    }
    // Defensive fallback in stripEffortSuffix when given an unsafe regex
    expect(stripEffortSuffix('gemini-4-neon-high', '(a|a)*b')).toBe('gemini-4-neon');
    expect(
      validateModelRates({ ...DEFAULT_MODEL_RATES, ignored_patterns: ['a*b*c*d*e*f'] }).ok,
    ).toBe(false);

    const prefixed = priceUsageEvent(
      'gemini-4-neon-20261201',
      { input_tokens: 1_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, output_tokens: 0 },
      {
        ...DEFAULT_MODEL_RATES,
        aliases: { ...DEFAULT_MODEL_RATES.aliases, 'gemini-4': 'gemini-4-carbon' },
      },
    );
    expect(prefixed.ignored).toBe(false);
    if (!prefixed.ignored) {
      expect(prefixed.canonical_model).toBe('gemini-4-neon');
    }
  });
});

describe('calibration: 3-sample median lock, quiet margin, redrift, admin_override immunity, rollover', () => {
  const calConfig = createDefaultGroupConfig().calibration;

  it('locks preset cap on 3rd sample using median, ignores <25% jitter, redrifts on 3 same-dir >25% samples', () => {
    let state = emptyCalibrationState();
    let cap = 150;
    let src: 'preset' | 'auto_median' | 'admin_override' = 'preset';

    // Sample 1: 180 -> still preset
    let r = applyCalibrationSample(cap, src, state, 180, calConfig);
    expect(r.locked).toBe(false);
    state = r.nextState;

    // Sample 2: 240 -> still preset
    r = applyCalibrationSample(cap, src, state, 240, calConfig);
    expect(r.locked).toBe(false);
    state = r.nextState;

    // Sample 3: 200 -> locks median([180, 200, 240]) = 200
    r = applyCalibrationSample(cap, src, state, 200, calConfig);
    expect(r.locked).toBe(true);
    expect(r.newCapUsd).toBe(200);
    expect(r.newCapSource).toBe('auto_median');
    cap = r.newCapUsd!;
    src = r.newCapSource!;
    state = r.nextState;

    // 25% exact boundary is NOT strictly > 25% (200 * 1.25 = 250)
    r = applyCalibrationSample(cap, src, state, 250, calConfig);
    expect(r.redrifted).toBe(false);
    expect(r.nextState.redrift_samples).toEqual([]);
    state = r.nextState;

    // 2 up-drift samples then 1 opposite down-drift resets streak
    r = applyCalibrationSample(cap, src, state, 280, calConfig);
    state = r.nextState;
    r = applyCalibrationSample(cap, src, state, 300, calConfig);
    state = r.nextState;
    expect(state.redrift_samples).toHaveLength(2);

    r = applyCalibrationSample(cap, src, state, 120, calConfig); // opposite direction!
    state = r.nextState;
    expect(state.redrift_direction).toBe('down');
    expect(state.redrift_samples).toEqual([120]);

    // 2 more down-drift samples -> re-locks median([120, 100, 140]) = 120
    r = applyCalibrationSample(cap, src, state, 100, calConfig);
    state = r.nextState;
    r = applyCalibrationSample(cap, src, state, 140, calConfig);
    expect(r.redrifted).toBe(true);
    expect(r.newCapUsd).toBe(120);
  });

  it('never clobbers admin_override cap', () => {
    const state = emptyCalibrationState();
    const r = applyCalibrationSample(999, 'admin_override', state, 200, calConfig);
    expect(r.newCapUsd).toBeNull();
    expect(r.newCapSource).toBeNull();
    expect(r.locked).toBe(false);
    expect(r.redrifted).toBe(false);
  });

  it('detects reset_at rollover (unified >60s shift or null toggle, eliminating (60s,120s] dead zone)', () => {
    expect(detectWindowRollover(null, null)).toBe(false);
    expect(detectWindowRollover(null, '2026-12-07T17:00:00Z')).toBe(true);
    expect(detectWindowRollover('2026-12-07T17:00:00Z', '2026-12-07T17:01:00Z')).toBe(false);
    expect(detectWindowRollover('2026-12-07T17:00:00Z', '2026-12-07T17:01:01Z')).toBe(true);
    expect(detectWindowRollover('2026-12-07T17:00:00Z', '2026-12-07T17:01:30Z')).toBe(true);
  });

  it('flags spurious idle resets only when existing reset_at is strictly > obsMs + 60s', () => {
    const resetAt = '2026-12-14T11:20:20Z';
    // Unexpired active window (> 60s before reset_at) receiving reset_at: null -> spurious
    expect(isSpuriousIdleReset(resetAt, null, Date.parse('2026-12-12T03:20:25Z'))).toBe(true);
    expect(isSpuriousIdleReset(resetAt, null, Date.parse('2026-12-14T11:19:19Z'))).toBe(true);
    // Within 60s clock-skew tolerance or after reset_at -> legitimate transition to idle
    expect(isSpuriousIdleReset(resetAt, null, Date.parse('2026-12-14T11:19:20Z'))).toBe(false);
    expect(isSpuriousIdleReset(resetAt, null, Date.parse('2026-12-14T11:25:00Z'))).toBe(false);
    // Already idle or incoming active reset_at -> never spurious
    expect(isSpuriousIdleReset(null, null, Date.parse('2026-12-12T03:20:25Z'))).toBe(false);
    expect(
      isSpuriousIdleReset(resetAt, '2026-12-14T11:20:20Z', Date.parse('2026-12-12T03:20:25Z')),
    ).toBe(false);
  });

  it('rejects noisy quiet-margin samples via Q4 and locks after 3 clean non-overlapping samples in D1', async () => {
    const db = createTestD1();
    try {
      const t0 = Date.parse('2026-12-07T10:00:00Z');
      const resetAt = '2026-12-07T15:00:00Z';
      await db.batch([
        ...buildInitGroupStatements(db, 'g1', 'Test Group', 'ultra_5x', toUtcIso(t0)),
        db
          .prepare(
            `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
             VALUES ('g1', 'alice', 'operator', 'Alice', 'admin', 'active', 1.0, ?, ?)`,
          )
          .bind(toUtcIso(t0), toUtcIso(t0)),
        db
          .prepare(
            `INSERT INTO devices (group_id, device_id, user_id, token_hash, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms)
             VALUES ('g1', 'mac1', 'alice', 'hash1', 'active', 'macos', '0.1.0', ?, ?, '2026-12-07T14:00:00Z', 0)`,
          )
          .bind(toUtcIso(t0), toUtcIso(t0)),
      ]);

      // Helper to insert a clean event at exact timestamp
      const addEvent = async (id: string, tsIso: string, quotaUsd: number) => {
        insertTestSegment(db, {
          groupId: 'g1',
          userId: 'alice',
          deviceId: 'mac1',
          ingestedAt: tsIso,
          events: [
            {
              eventId: id,
              eventTs: tsIso,
              model: 'gemini-4-neon',
              poolId: 'gemini',
              inputTokens: 1000,
              outputTokens: 100,
              apiUsd: quotaUsd,
              quotaUsd,
            },
          ],
        });
      };

      // Anchor 0: 10:00:00Z at 100%
      await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 100.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:00:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:00:05Z'),
      );

      // Noisy event right inside quiet margin of Anchor 1 (10:10:00Z -> event at 10:09:30Z)
      await addEvent('e_noisy', '2026-12-07T10:09:30Z', 10.0);

      // Anchor 1: 10:10:00Z at 95% (becomes pending_end)
      await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 95.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:10:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:10:05Z'),
      );

      // Anchor 2 at 10:15:00Z triggers confirmation of noisy pair [10:00, 10:10] -> REJECTED!
      const rNoisy = await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 95.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:15:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:15:05Z'),
      );
      expect(rNoisy.sampleRecorded).toBe(false);

      // Now produce 3 clean non-overlapping intervals with exact cap estimates: 190, 210, 200 -> median 200!
      // Interval 1: [10:10, 10:30], drop 10% (95 -> 85), clean event at 10:20 of $19 -> cHat = 190
      await addEvent('e_c1', '2026-12-07T10:20:00Z', 19.0);
      await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 85.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:30:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:33:00Z'), // already >120s past 10:30
      );

      // Interval 2: [10:30, 10:50], drop 10% (85 -> 75), clean event at 10:40 of $21 -> cHat = 210
      await addEvent('e_c2', '2026-12-07T10:40:00Z', 21.0);
      await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 75.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:50:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:53:00Z'),
      );

      // Interval 3: [10:50, 11:10], drop 10% (75 -> 65), clean event at 11:00 of $20 -> cHat = 200 -> LOCKS!
      await addEvent('e_c3', '2026-12-07T11:00:00Z', 20.0);
      const rLock = await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 65.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T11:10:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T11:13:00Z'),
      );

      expect(rLock.sampleRecorded).toBe(true);
      expect(rLock.capUpdated).toBe(true);

      const win = await db
        .prepare(
          `SELECT cap_usd, cap_source FROM quota_windows WHERE group_id = 'g1' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .first<{ cap_usd: number; cap_source: string }>();
      expect(win?.cap_source).toBe('auto_median');
      expect(win?.cap_usd).toBeCloseTo(200.0, 6);
    } finally {
      db.close();
    }
  });

  it('uses newly locked auto_median cap on double confirmation and ignores paused members offline devices', async () => {
    const db = createTestD1();
    try {
      const t0 = Date.parse('2026-12-07T10:00:00Z');
      const resetAt = '2026-12-07T15:00:00Z';
      await db.batch([
        ...buildInitGroupStatements(db, 'g1', 'Test Group', 'ultra_5x', toUtcIso(t0)),
        db
          .prepare(
            `INSERT INTO persons (person_id, display_name, is_operator, name_customized, created_at, updated_at)
             VALUES ('per_bob', 'Bob', 0, 1, ?, ?)`,
          )
          .bind(toUtcIso(t0), toUtcIso(t0)),
        db
          .prepare(
            `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
             VALUES ('g1', 'alice', 'operator', 'Alice', 'admin', 'active', 1.0, ?, ?),
                    ('g1', 'bob', 'per_bob', 'Bob', 'member', 'paused', 0.0, ?, ?)`,
          )
          .bind(toUtcIso(t0), toUtcIso(t0), toUtcIso(t0), toUtcIso(t0)),
        db
          .prepare(
            `INSERT INTO devices (group_id, device_id, user_id, token_hash, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms)
             VALUES ('g1', 'mac1', 'alice', 'h1', 'active', 'macos', '0.1.0', ?, ?, '2026-12-07T14:00:00Z', 0),
                    ('g1', 'bob-old', 'bob', 'h2', 'active', 'macos', '0.1.0', ?, ?, '2026-12-01T00:00:00Z', 0)`,
          )
          .bind(toUtcIso(t0), toUtcIso(t0), toUtcIso(t0), toUtcIso(t0)),
        // Pre-seed same-cycle window + 2 samples + pending_end so the next anchor confirms sample #3
        // (locks auto_median=200) AND simultaneously confirms sample #4 (300 -> redrift_samples, NOT samples!)
        db
          .prepare(
            `UPDATE quota_windows
             SET reset_at = ?, observed_at = '2026-12-07T10:10:00Z', remaining_pct = 90.0
             WHERE group_id = 'g1' AND pool_id = 'gemini' AND window_type = '5h'`,
          )
          .bind(resetAt),
        db
          .prepare(
            `INSERT INTO config_kv (group_id, key, value_json, updated_at) VALUES ('g1', 'cal:gemini:5h', ?, ?)`,
          )
          .bind(
            JSON.stringify({
              version: 1,
              start_anchor: {
                observed_at: '2026-12-07T10:00:00Z',
                remaining_pct: 100,
                reset_at: resetAt,
              },
              pending_end: {
                observed_at: '2026-12-07T10:10:00Z',
                remaining_pct: 90,
                reset_at: resetAt,
              },
              samples: [190, 210],
              redrift_samples: [],
              redrift_direction: null,
            }),
            toUtcIso(t0),
          ),
      ]);

      insertTestSegment(db, {
        groupId: 'g1',
        userId: 'alice',
        deviceId: 'mac1',
        ingestedAt: '2026-12-07T10:20:00Z',
        events: [
          {
            eventId: 'e3',
            eventTs: '2026-12-07T10:05:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            inputTokens: 1000,
            outputTokens: 100,
            apiUsd: 20.0,
            quotaUsd: 20.0,
          },
          {
            eventId: 'e4',
            eventTs: '2026-12-07T10:20:00Z',
            model: 'gemini-4-neon',
            poolId: 'gemini',
            inputTokens: 1000,
            outputTokens: 100,
            apiUsd: 30.0,
            quotaUsd: 30.0,
          },
        ],
      });

      const res = await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 80.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:30:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:35:00Z'),
      );
      expect(res.capUpdated).toBe(true);

      const calRow = await db
        .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'g1' AND key = 'cal:gemini:5h'`)
        .first<{ value_json: string }>();
      const cal = JSON.parse(calRow!.value_json) as {
        samples: number[];
        redrift_samples: number[];
        redrift_direction: string | null;
      };
      expect(cal.samples).toEqual([]);
      expect(cal.redrift_direction).toBe('up');
      expect(cal.redrift_samples).toEqual([300]);
    } finally {
      db.close();
    }
  });

  it('S-P0-4 & P1 calibration deadlocks: unpriced events skip without locking, 0-device/offline>24h members do not stall logsComplete, fast-clock observed_at is normalized, string version coerces to number', async () => {
    const db = createTestD1();
    try {
      const t0 = Date.parse('2026-12-07T10:00:00Z');
      const resetAt = '2026-12-07T15:00:00Z';
      await db.batch([
        ...buildInitGroupStatements(db, 'g1', 'Test Group', 'ultra_5x', toUtcIso(t0)),
        // Alice (1 recent device), Bob (active member with 0 devices!), Carol (active member with device offline >24h!)
        db
          .prepare(
            `INSERT INTO persons (person_id, display_name, is_operator, name_customized, created_at, updated_at)
             VALUES ('per_bob', 'Bob', 0, 1, ?, ?),
                    ('per_carol', 'Carol', 0, 1, ?, ?)`,
          )
          .bind(toUtcIso(t0), toUtcIso(t0), toUtcIso(t0), toUtcIso(t0)),
        db
          .prepare(
            `INSERT INTO members (group_id, user_id, person_id, display_name, role, status, share_weight, joined_at, created_at)
             VALUES ('g1', 'alice', 'operator', 'Alice', 'admin', 'active', 0.4, ?, ?),
                    ('g1', 'bob', 'per_bob', 'Bob', 'member', 'active', 0.3, ?, ?),
                    ('g1', 'carol', 'per_carol', 'Carol', 'member', 'active', 0.3, ?, ?)`,
          )
          .bind(toUtcIso(t0), toUtcIso(t0), toUtcIso(t0), toUtcIso(t0), toUtcIso(t0), toUtcIso(t0)),
        db
          .prepare(
            `INSERT INTO devices (group_id, device_id, user_id, token_hash, status, os, agent_version, enrolled_at, last_seen_at, logs_flushed_until, clock_skew_ms)
             VALUES ('g1', 'alice-mac', 'alice', 'h1', 'active', 'macos', '2.1.0', ?, ?, '2026-12-07T14:00:00Z', 0),
                    ('g1', 'carol-stale', 'carol', 'h3', 'active', 'linux', '2.1.0', '2026-12-01T00:00:00Z', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z', 0)`,
          )
          .bind(toUtcIso(t0), toUtcIso(t0)),
        // Seed a stringified version "3" in config_kv to prove Number() coercion prevents "31" CAS deadlock
        db
          .prepare(
            `INSERT INTO config_kv (group_id, key, value_json, updated_at) VALUES ('g1', 'cal:gemini:5h', ?, ?)`,
          )
          .bind(
            JSON.stringify({
              version: '3',
              start_anchor: null,
              pending_end: null,
              samples: [],
              redrift_samples: [],
              redrift_direction: null,
            }),
            toUtcIso(t0),
          ),
      ]);

      const addEvent = async (
        id: string,
        tsIso: string,
        quotaUsd: number,
        isUnpriced: 0 | 1 = 0,
      ) => {
        insertTestSegment(db, {
          groupId: 'g1',
          userId: 'alice',
          deviceId: 'alice-mac',
          ingestedAt: tsIso,
          events: [
            {
              eventId: id,
              eventTs: tsIso,
              model: 'gemini-4-neon',
              poolId: 'gemini',
              inputTokens: 1000,
              outputTokens: 100,
              apiUsd: quotaUsd,
              quotaUsd,
              isUnpriced,
            },
          ],
        });
      };

      // Fast-clock device reports observed_at = 10:03:00Z while serverNow = 10:00:00Z (+180s skew) -> normalized to 10:00:00Z!
      const fastAnchor = await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 100.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:03:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:00:00Z'),
        { deviceId: 'alice-mac', tokenHash: 'h1', clockSkewMs: 180_000 },
      );
      expect(fastAnchor.updated).toBe(true);
      const winAfterFast = await db
        .prepare(
          `SELECT observed_at FROM quota_windows WHERE group_id = 'g1' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .first<{ observed_at: string }>();
      expect(winAfterFast?.observed_at).toBe('2026-12-07T10:00:00Z');

      // Verify string version "3" was coerced to integer 4 (NOT "31"!)
      const calAfterFast = await db
        .prepare(`SELECT value_json FROM config_kv WHERE group_id = 'g1' AND key = 'cal:gemini:5h'`)
        .first<{ value_json: string }>();
      expect(JSON.parse(calAfterFast!.value_json).version).toBe(4);

      // Interval 0: contains an unpriced event -> rejected (no cap pollution), start_anchor advances to 10:15!
      await addEvent('e_unpriced', '2026-12-07T10:08:00Z', 50.0, 1);
      const unpricedRes = await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 90.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:15:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:18:00Z'),
      );
      expect(unpricedRes.updated).toBe(true);
      expect(unpricedRes.sampleRecorded).toBe(false);

      // Next 3 clean intervals succeed despite Bob (0 devices) and Carol (offline >24h) -> locks auto_median=200!
      await addEvent('e_clean1', '2026-12-07T10:25:00Z', 19.0, 0);
      await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 80.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:35:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:38:00Z'),
      );

      await addEvent('e_clean2', '2026-12-07T10:45:00Z', 21.0, 0);
      await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 70.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T10:55:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T10:58:00Z'),
      );

      await addEvent('e_clean3', '2026-12-07T11:05:00Z', 20.0, 0);
      const lockRes = await processAnchorForWindow(
        db,
        'g1',
        {
          pool_id: 'gemini',
          window_type: '5h',
          remaining_pct: 60.0,
          reset_at: resetAt,
          observed_at: '2026-12-07T11:15:00Z',
          source: 't3_cache',
          account_verified: true,
        },
        calConfig,
        Date.parse('2026-12-07T11:18:00Z'),
      );
      expect(lockRes.sampleRecorded).toBe(true);
      expect(lockRes.capUpdated).toBe(true);

      const finalWin = await db
        .prepare(
          `SELECT cap_usd, cap_source FROM quota_windows WHERE group_id = 'g1' AND pool_id = 'gemini' AND window_type = '5h'`,
        )
        .first<{ cap_usd: number; cap_source: string }>();
      expect(finalWin?.cap_source).toBe('auto_median');
      expect(finalWin?.cap_usd).toBeCloseTo(200.0, 6);
    } finally {
      db.close();
    }
  });
});
