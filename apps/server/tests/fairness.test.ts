import { describe, expect, it } from 'vitest';
import {
  computeWindowEffectiveTiming,
  dualWindowAllocate,
  evalPersonalAlertStatus,
  formatCountdown,
  waterFillRemaining,
} from '../src/fairness.js';

const LOCAL_STATE_CACHE_FIXTURE = {
  pools: {
    gemini: {
      w5h: {
        cap_usd: 150.0,
        official_remaining_pct: 64.0,
        unexplained_pct: 0.0,
        user_quota_usd: 42.0,
        user_remaining_quota_usd: 8.0,
        status: 'WARN_80',
      },
      w7d: {
        cap_usd: 600.0,
        official_remaining_pct: 62.0,
        unexplained_pct: 1.0,
        user_quota_usd: 110.0,
        user_remaining_quota_usd: 88.0,
        status: 'OK',
      },
    },
  },
} as const;

describe('fairness: ADR-0007 v2 dual-window math', () => {
  const eq3 = {
    alice: { status: 'active' as const, weight: 1 / 3 },
    bob: { status: 'active' as const, weight: 1 / 3 },
    carol: { status: 'active' as const, weight: 1 / 3 },
  };

  it('matches canonical local-state-cache fixture to 1e-6', () => {
    const g5 = LOCAL_STATE_CACHE_FIXTURE.pools.gemini.w5h;
    const g7 = LOCAL_STATE_CACHE_FIXTURE.pools.gemini.w7d;

    const res = dualWindowAllocate({
      memberMeta: eq3,
      spent7d: { alice: g7.user_quota_usd, bob: 70.0, carol: 42.0 },
      spent5h: { alice: g5.user_quota_usd, bob: 12.0, carol: 0.0 },
      cap7d: g7.cap_usd,
      cap5h: g5.cap_usd,
      officialRem7dPct: g7.official_remaining_pct,
      officialRem5hPct: g5.official_remaining_pct,
    });

    expect(Math.abs(res.wRem.alice - g7.user_remaining_quota_usd)).toBeLessThan(1e-6);
    expect(Math.abs(res.aRem.alice - g5.user_remaining_quota_usd)).toBeLessThan(1e-6);
    expect(Math.abs((res.unexp7 ?? 0) - g7.unexplained_pct)).toBeLessThan(1e-6);
    expect(Math.abs((res.unexp5 ?? 0) - g5.unexplained_pct)).toBeLessThan(1e-6);
    expect(res.status5h.alice).toBe('WARN_80');
    expect(res.status7d.alice).toBe('OK');
  });

  it('stale official 100% snapshot after removed member spent $60 caps physical remaining at $40', () => {
    const res = dualWindowAllocate({
      memberMeta: {
        a: { status: 'removed', weight: 0.5 },
        b: { status: 'active', weight: 0.5 },
        c: { status: 'active', weight: 0.5 },
      },
      spent7d: { a: 60.0, b: 0.0, c: 0.0 },
      spent5h: { a: 60.0, b: 0.0, c: 0.0 },
      cap7d: 100.0,
      cap5h: 100.0,
      officialRem7dPct: 100.0,
      officialRem5hPct: 100.0,
    });

    expect(res.wRem.a).toBe(0);
    expect(res.status7d.a).toBe('N_A');
    expect(res.reason7d.a).toBe('paused_or_zero_weight');
    expect(res.wRem.b).toBeCloseTo(20.0, 6);
    expect(res.wRem.c).toBeCloseTo(20.0, 6);
    expect(res.wRem.a + res.wRem.b + res.wRem.c).toBeCloseTo(40.0, 6);
  });

  it('squeezed member (40% spent, pool only $10 left) is NOT falsely labeled OVER_100', () => {
    const res = dualWindowAllocate({
      memberMeta: {
        a: { status: 'active', weight: 0.5 },
        b: { status: 'active', weight: 0.5 },
      },
      spent7d: { a: 20.0, b: 0.0 },
      spent5h: { a: 20.0, b: 0.0 },
      cap7d: 100.0,
      cap5h: 100.0,
      officialRem7dPct: 10.0,
      officialRem5hPct: 10.0,
    });

    expect(res.wRem.a).toBe(0);
    expect(res.aRem.a).toBe(0);
    expect(res.wRem.b).toBeCloseTo(10.0, 6);
    expect(res.status7d.a).toBe('OK');
    expect(res.status5h.a).toBe('OK');
    expect(res.reason7d.a).toBe('pool_squeezed');
    expect(res.reason5h.a).toBe('pool_squeezed');
  });

  it('marks partially squeezed 7d & 5h (>2% cut by pool/water-fill) as pool_squeezed while keeping status orthogonal and ignoring tiny jitter', () => {
    // Reproduces 3-member Ultra 20x group where 1 member logged $573.10 and official 7d is 47.8% ($1147.20):
    // water-fill reserves $573.10 each for the other two members, leaving $0.33 each (< $226.90 nominal).
    const res = dualWindowAllocate({
      memberMeta: eq3,
      spent7d: { alice: 573.1, bob: 0.0, carol: 0.0 },
      spent5h: { alice: 2.24, bob: 0.0, carol: 0.0 },
      cap7d: 2400.0,
      cap5h: 600.0,
      officialRem7dPct: 47.8,
      officialRem5hPct: 92.7,
    });

    expect(res.wRem.alice).toBeGreaterThan(0);
    expect(res.wRem.alice).toBeLessThan(1.0);
    expect(res.aRem.alice).toBeCloseTo(res.wRem.alice, 6);
    expect(res.status7d.alice).toBe('OK');
    expect(res.status5h.alice).toBe('OK');
    expect(res.reason7d.alice).toBe('pool_squeezed');
    expect(res.reason5h.alice).toBe('pool_squeezed');

    // Tiny 1% snapshot jitter ($88 vs $90 on $200 fair cap) stays 'normal'
    const mild = dualWindowAllocate({
      memberMeta: eq3,
      spent7d: { alice: 110.0, bob: 70.0, carol: 42.0 },
      spent5h: { alice: 42.0, bob: 12.0, carol: 0.0 },
      cap7d: 600.0,
      cap5h: 150.0,
      officialRem7dPct: 62.0,
      officialRem5hPct: 64.0,
    });
    expect(mild.reason7d.alice).toBe('normal');
    expect(mild.reason5h.alice).toBe('normal');
  });

  it('7d-exhausted Alice gets $0 in 5h, Bob & Carol renormalize 50/50 to $75 each', () => {
    const res = dualWindowAllocate({
      memberMeta: eq3,
      spent7d: { alice: 220.0, bob: 50.0, carol: 30.0 },
      spent5h: { alice: 0.0, bob: 0.0, carol: 0.0 },
      cap7d: 600.0,
      cap5h: 150.0,
      officialRem7dPct: 50.0,
      officialRem5hPct: 100.0,
    });

    expect(res.wRem.alice).toBe(0);
    expect(res.aRem.alice).toBe(0);
    expect(res.reason7d.alice).toBe('personal_7d_exhausted');
    expect(res.reason5h.alice).toBe('personal_7d_exhausted');
    expect(res.aRem.bob).toBeCloseTo(75.0, 6);
    expect(res.aRem.carol).toBeCloseTo(75.0, 6);
  });

  it('handles unequal 60/40 weights under constrained pool remaining', () => {
    const res = dualWindowAllocate({
      memberMeta: {
        a: { status: 'active', weight: 0.6 },
        b: { status: 'active', weight: 0.4 },
      },
      spent7d: { a: 30.0, b: 10.0 },
      spent5h: { a: 30.0, b: 10.0 },
      cap7d: 100.0,
      cap5h: 100.0,
      officialRem7dPct: 50.0,
      officialRem5hPct: 50.0,
    });

    expect(res.wRem.a).toBeCloseTo(24.0, 6);
    expect(res.wRem.b).toBeCloseTo(26.0, 6);
    expect(res.aRem.a).toBeCloseTo(24.0, 6);
    expect(res.aRem.b).toBeCloseTo(26.0, 6);
  });

  it('enforces strict conservation across all 4 tail-borrow combinations (never double-counts)', () => {
    const twoEq = {
      a: { status: 'active' as const, weight: 0.5 },
      b: { status: 'active' as const, weight: 0.5 },
    };
    for (const tail7d of [false, true]) {
      for (const tail5h of [false, true]) {
        const res = dualWindowAllocate({
          memberMeta: twoEq,
          spent7d: { a: 0.0, b: 0.0 },
          spent5h: { a: 0.0, b: 0.0 },
          cap7d: 200.0,
          cap5h: 100.0,
          officialRem7dPct: 100.0,
          officialRem5hPct: 100.0,
          tail7d,
          tail5h,
        });

        expect(res.wRem.a + res.wRem.b).toBeCloseTo(200.0, 6);
        expect(res.aRem.a + res.aRem.b).toBeCloseTo(100.0, 6);
        expect(res.aRem.a).toBeLessThanOrEqual(res.wRem.a + 1e-9);
        expect(res.aRem.b).toBeLessThanOrEqual(res.wRem.b + 1e-9);

        // Official 0% returns $0 across all 4 combinations
        const r0 = dualWindowAllocate({
          memberMeta: twoEq,
          spent7d: { a: 10.0, b: 10.0 },
          spent5h: { a: 5.0, b: 5.0 },
          cap7d: 200.0,
          cap5h: 100.0,
          officialRem7dPct: 0.0,
          officialRem5hPct: 0.0,
          tail7d,
          tail5h,
        });
        expect(r0.wRem.a + r0.wRem.b).toBe(0);
        expect(r0.aRem.a + r0.aRem.b).toBe(0);
      }
    }
  });

  it('evaluates half-open personal alert boundaries accurately & suppresses during tail borrow', () => {
    expect(evalPersonalAlertStatus(true, 79.99, 100, false).status).toBe('OK');
    expect(evalPersonalAlertStatus(true, 80.0, 100, false).status).toBe('WARN_80');
    expect(evalPersonalAlertStatus(true, 94.95, 100, false).status).toBe('WARN_80');
    expect(evalPersonalAlertStatus(true, 95.0, 100, false).status).toBe('WARN_95');
    expect(evalPersonalAlertStatus(true, 99.95, 100, false).status).toBe('WARN_95');
    expect(evalPersonalAlertStatus(true, 100.0, 100, false).status).toBe('OVER_100');
    expect(evalPersonalAlertStatus(true, 130.0, 100, true).status).toBe('OK');
    expect(evalPersonalAlertStatus(false, 50.0, 100, false).status).toBe('N_A');
  });

  it('never carries over previous expired window 0% snapshot or opens tail borrow after reset_at', () => {
    const timing = computeWindowEffectiveTiming(
      {
        pool_id: 'gemini',
        window_type: '5h',
        cap_usd: 150,
        cap_source: 'preset',
        remaining_pct: 0.0,
        reset_at: '2026-12-07T12:00:00Z',
        accounting_started_at: '2026-12-07T07:00:00Z',
        source: 't3_cache',
        observed_at: '2026-12-07T11:55:00Z',
      },
      '5h',
      Date.parse('2026-12-07T12:05:00Z'),
      3600,
    );
    expect(timing.activeWindow).toBe(false);
    expect(timing.officialRemainingPct).toBeNull();
    expect(timing.tailBorrowOpen).toBe(false);
    expect(timing.effectiveStartIso).toBe('2026-12-07T12:00:00Z');
  });

  it('passes all 648 grid cases: conservation, strict 7d->5h cap, paused handling, and spend invariance', () => {
    const metaSets = [
      {
        a: { status: 'active' as const, weight: 1 / 3 },
        b: { status: 'active' as const, weight: 1 / 3 },
        c: { status: 'active' as const, weight: 1 / 3 },
      },
      {
        a: { status: 'active' as const, weight: 0.5 },
        b: { status: 'active' as const, weight: 0.3 },
        c: { status: 'active' as const, weight: 0.2 },
      },
      {
        a: { status: 'active' as const, weight: 0.5 },
        b: { status: 'active' as const, weight: 0.5 },
        c: { status: 'paused' as const, weight: 0.5 },
      },
    ];

    let checked = 0;
    for (const meta of metaSets) {
      for (const xa7 of [0.0, 40.0, 120.0, 240.0]) {
        for (const xb7 of [0.0, 60.0, 180.0]) {
          for (const xc7 of [0.0, 30.0]) {
            const s7 = { a: xa7, b: xb7, c: xc7 };
            const rem7Pct = Math.max(0.0, ((300.0 - (xa7 + xb7 + xc7)) / 300.0) * 100.0);
            for (const xa5 of [0.0, 20.0, 65.0]) {
              for (const xb5 of [0.0, 15.0, 50.0]) {
                const s5 = { a: xa5, b: xb5, c: 0.0 };
                const rem5Pct = Math.max(0.0, ((100.0 - (xa5 + xb5)) / 100.0) * 100.0);

                const res = dualWindowAllocate({
                  memberMeta: meta,
                  spent7d: s7,
                  spent5h: s5,
                  cap7d: 300.0,
                  cap5h: 100.0,
                  officialRem7dPct: rem7Pct,
                  officialRem5hPct: rem5Pct,
                });

                const b7Exp = Math.max(0.0, 300.0 - (xa7 + xb7 + xc7));
                const b5Exp = Math.max(0.0, 100.0 - (xa5 + xb5));

                const sumW = res.wRem.a + res.wRem.b + res.wRem.c;
                const sumA = res.aRem.a + res.aRem.b + res.aRem.c;
                expect(sumW).toBeLessThanOrEqual(b7Exp + 1e-9);
                expect(sumA).toBeLessThanOrEqual(Math.min(b5Exp, b7Exp) + 1e-9);

                for (const m of ['a', 'b', 'c'] as const) {
                  expect(res.aRem[m]).toBeLessThanOrEqual(res.wRem[m] + 1e-9);
                  if (meta[m].status !== 'active') {
                    expect(res.wRem[m]).toBe(0);
                    expect(res.aRem[m]).toBe(0);
                    expect(res.status7d[m]).toBe('N_A');
                  }
                }

                // Invariance when 'a' spends delta <= a_rem['a']
                if (res.aRem.a > 1.0) {
                  const delta = res.aRem.a * 0.5;
                  const resNext = dualWindowAllocate({
                    memberMeta: meta,
                    spent7d: { ...s7, a: s7.a + delta },
                    spent5h: { ...s5, a: s5.a + delta },
                    cap7d: 300.0,
                    cap5h: 100.0,
                    officialRem7dPct: Math.max(0.0, ((b7Exp - delta) / 300.0) * 100.0),
                    officialRem5hPct: Math.max(0.0, ((b5Exp - delta) / 100.0) * 100.0),
                  });

                  for (const other of ['b', 'c'] as const) {
                    expect(Math.abs(resNext.wRem[other] - res.wRem[other])).toBeLessThan(1e-6);
                    expect(Math.abs(resNext.aRem[other] - res.aRem[other])).toBeLessThan(1e-6);
                  }
                }

                checked += 1;
              }
            }
          }
        }
      }
    }

    expect(checked).toBe(648);
  });

  it('handles null official remaining (ledger fallback) and pre-deduct rebound cleanly', () => {
    const rNull = dualWindowAllocate({
      memberMeta: eq3,
      spent7d: { alice: 30.0, bob: 0.0, carol: 0.0 },
      spent5h: { alice: 10.0, bob: 0.0, carol: 0.0 },
      cap7d: 300.0,
      cap5h: 90.0,
      officialRem7dPct: null,
      officialRem5hPct: null,
    });
    expect(rNull.unexp7).toBeNull();
    expect(rNull.unexp5).toBeNull();
    expect(rNull.wRem.alice).toBeCloseTo(70.0, 6);
    expect(rNull.aRem.alice).toBeCloseTo(20.0, 6);

    const r90 = dualWindowAllocate({
      memberMeta: eq3,
      spent7d: { alice: 30.0, bob: 0.0, carol: 0.0 },
      spent5h: { alice: 15.0, bob: 0.0, carol: 0.0 },
      cap7d: 300.0,
      cap5h: 150.0,
      officialRem7dPct: 90.0,
      officialRem5hPct: 90.0,
    });
    const r92 = dualWindowAllocate({
      memberMeta: eq3,
      spent7d: { alice: 30.0, bob: 0.0, carol: 0.0 },
      spent5h: { alice: 15.0, bob: 0.0, carol: 0.0 },
      cap7d: 300.0,
      cap5h: 150.0,
      officialRem7dPct: 92.0,
      officialRem5hPct: 92.0,
    });
    expect(r90.status7d.alice).toBe('OK');
    expect(r92.status7d.alice).toBe('OK');
    expect(r92.aRem.alice).toBeGreaterThanOrEqual(r90.aRem.alice - 1e-9);
  });

  it('passes all 648 grid cases under 7d tail-borrow mode with strict conservation', () => {
    const metaSets = [
      {
        a: { status: 'active' as const, weight: 1 / 3 },
        b: { status: 'active' as const, weight: 1 / 3 },
        c: { status: 'active' as const, weight: 1 / 3 },
      },
      {
        a: { status: 'active' as const, weight: 0.5 },
        b: { status: 'active' as const, weight: 0.3 },
        c: { status: 'active' as const, weight: 0.2 },
      },
      {
        a: { status: 'active' as const, weight: 0.5 },
        b: { status: 'active' as const, weight: 0.5 },
        c: { status: 'paused' as const, weight: 0.5 },
      },
    ];

    let checked = 0;
    for (const meta of metaSets) {
      for (const xa7 of [0.0, 40.0, 120.0, 240.0]) {
        for (const xb7 of [0.0, 60.0, 180.0]) {
          for (const xc7 of [0.0, 30.0]) {
            const s7 = { a: xa7, b: xb7, c: xc7 };
            const rem7Pct = Math.max(0.0, ((300.0 - (xa7 + xb7 + xc7)) / 300.0) * 100.0);
            for (const xa5 of [0.0, 20.0, 65.0]) {
              for (const xb5 of [0.0, 15.0, 50.0]) {
                const s5 = { a: xa5, b: xb5, c: 0.0 };
                const rem5Pct = Math.max(0.0, ((100.0 - (xa5 + xb5)) / 100.0) * 100.0);

                const res = dualWindowAllocate({
                  memberMeta: meta,
                  spent7d: s7,
                  spent5h: s5,
                  cap7d: 300.0,
                  cap5h: 100.0,
                  officialRem7dPct: rem7Pct,
                  officialRem5hPct: rem5Pct,
                  tail7d: true,
                  tail5h: false,
                });

                const b7Exp = Math.max(0.0, 300.0 - (xa7 + xb7 + xc7));
                const b5Exp = Math.max(0.0, 100.0 - (xa5 + xb5));

                const sumW = res.wRem.a + res.wRem.b + res.wRem.c;
                const sumA = res.aRem.a + res.aRem.b + res.aRem.c;
                expect(sumW).toBeLessThanOrEqual(b7Exp + 1e-9);
                expect(sumA).toBeLessThanOrEqual(Math.min(b5Exp, b7Exp) + 1e-9);

                for (const m of ['a', 'b', 'c'] as const) {
                  expect(res.aRem[m]).toBeLessThanOrEqual(res.wRem[m] + 1e-9);
                  if (meta[m].status !== 'active') {
                    expect(res.wRem[m]).toBe(0);
                    expect(res.aRem[m]).toBe(0);
                    expect(res.status7d[m]).toBe('N_A');
                    expect(res.reason7d[m]).toBe('paused_or_zero_weight');
                  } else {
                    expect(res.status7d[m]).toBe('OK');
                    expect(res.reason7d[m]).toBe('tail_borrow');
                  }
                }

                checked += 1;
              }
            }
          }
        }
      }
    }

    expect(checked).toBe(648);
  });

  it('waterFillRemaining handles empty eligible set and zero pool cleanly', () => {
    expect(waterFillRemaining({ a: 0, b: 0 }, { a: 0, b: 0 }, { a: 10, b: 10 }, 50)).toEqual({
      a: 0,
      b: 0,
    });
    expect(waterFillRemaining({ a: 1 }, { a: 0 }, { a: 10 }, 0)).toEqual({ a: 0 });
    const t0 = Date.parse('2026-12-07T10:00:00Z');
    expect(formatCountdown('2026-12-07T10:00:00Z', t0)).toBe('即将重置');
    expect(formatCountdown('2026-12-07T10:00:35Z', t0)).toBe('<1m 后重置');
    expect(formatCountdown('2026-12-07T10:02:05Z', t0)).toBe('2m 后重置');
  });
});
