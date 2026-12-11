import { describe, expect, it } from 'vitest';
import { formatOverviewWindowSpan } from '@/components/overview/overviewHelpers';

describe('formatOverviewWindowSpan', () => {
  it('formats 7D anchored span with month/day and time', () => {
    expect(
      formatOverviewWindowSpan({ idle: false, reset_at: '2026-12-14T02:00:00Z' }, '7d', 'UTC'),
    ).toBe('12/07 02:00 – 12/14 02:00');
  });

  it('formats 5H same-day span without repeating month/day', () => {
    expect(
      formatOverviewWindowSpan({ idle: false, reset_at: '2026-12-10T18:00:00Z' }, '5h', 'UTC'),
    ).toBe('13:00 – 18:00');
  });

  it('formats 5H cross-midnight span with month/day on both ends', () => {
    expect(
      formatOverviewWindowSpan({ idle: false, reset_at: '2026-12-11T02:00:00Z' }, '5h', 'UTC'),
    ).toBe('12/10 21:00 – 12/11 02:00');
  });

  it('converts spans accurately across timezones such as Asia/Shanghai vs UTC', () => {
    // 10:00 UTC -> 18:00 Asia/Shanghai (same-day 13:00 - 18:00 in Shanghai)
    expect(
      formatOverviewWindowSpan(
        { idle: false, reset_at: '2026-12-10T10:00:00Z' },
        '5h',
        'Asia/Shanghai',
      ),
    ).toBe('13:00 – 18:00');

    // 18:00 UTC -> 02:00+1 Asia/Shanghai (crosses midnight in Shanghai, same-day in UTC)
    expect(
      formatOverviewWindowSpan(
        { idle: false, reset_at: '2026-12-10T18:00:00Z' },
        '5h',
        'Asia/Shanghai',
      ),
    ).toBe('12/10 21:00 – 12/11 02:00');

    // 7D in Asia/Shanghai (+8h)
    expect(
      formatOverviewWindowSpan(
        { idle: false, reset_at: '2026-12-14T02:00:00Z' },
        '7d',
        'Asia/Shanghai',
      ),
    ).toBe('12/07 10:00 – 12/14 10:00');
  });

  it('returns null when window is idle, reset_at is null, or date is invalid', () => {
    expect(
      formatOverviewWindowSpan({ idle: true, reset_at: '2026-12-14T02:00:00Z' }, '7d', 'UTC'),
    ).toBeNull();
    expect(formatOverviewWindowSpan({ idle: false, reset_at: null }, '5h', 'UTC')).toBeNull();
    expect(
      formatOverviewWindowSpan({ idle: false, reset_at: 'not-a-date' }, '5h', 'UTC'),
    ).toBeNull();
  });
});
