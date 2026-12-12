import { describe, expect, it } from 'vitest';
import { detectInitialLocale, enMessages, interpolate, translate, zhMessages } from '@/i18n';

describe('i18n foundation', () => {
  it('detectInitialLocale prefers valid stored locale over navigator language', () => {
    expect(detectInitialLocale('en', 'zh-CN')).toBe('en');
    expect(detectInitialLocale('zh-CN', 'en-US')).toBe('zh-CN');
  });

  it('detectInitialLocale falls back to navigator language when stored value is absent or invalid', () => {
    expect(detectInitialLocale(null, 'zh-CN')).toBe('zh-CN');
    expect(detectInitialLocale(undefined, 'zh-TW')).toBe('zh-CN');
    expect(detectInitialLocale('fr', 'zh-HK')).toBe('zh-CN');
    expect(detectInitialLocale(null, 'en-US')).toBe('en');
    expect(detectInitialLocale(null, 'ja-JP')).toBe('en');
    expect(detectInitialLocale(null, null)).toBe('en');
  });

  it('interpolate replaces {name} placeholders and preserves unmatched tokens', () => {
    expect(interpolate('Hello {name}', { name: 'Alice' })).toBe('Hello Alice');
    expect(interpolate('{synced}/{total} synced', { synced: 2, total: 5 })).toBe('2/5 synced');
    expect(interpolate('No params {keep}', undefined)).toBe('No params {keep}');
    expect(interpolate('Missing {other}', { name: 'Bob' })).toBe('Missing {other}');
  });

  it('enMessages and zhMessages have 100% key parity and non-empty values', () => {
    const zhKeys = Object.keys(zhMessages).sort();
    const enKeys = Object.keys(enMessages).sort();
    expect(enKeys).toEqual(zhKeys);

    for (const key of zhKeys) {
      const k = key as keyof typeof zhMessages;
      expect(zhMessages[k].trim().length).toBeGreaterThan(0);
      expect(enMessages[k].trim().length).toBeGreaterThan(0);
    }
  });

  it('translate resolves localized messages with interpolation', () => {
    expect(translate('zh-CN', 'nav.overview')).toBe('总览');
    expect(translate('en', 'nav.overview')).toBe('Overview');
    expect(translate('zh-CN', 'nav.groupSettings')).toBe('常规');
    expect(translate('en', 'nav.groupSettings')).toBe('General');
    expect(translate('zh-CN', 'overview.fairness.title')).toBe('成员配额');
    expect(translate('en', 'overview.fairness.title')).toBe('Member quotas');
    expect(translate('en', 'header.group.memberCount', { count: 4 })).toBe('4 members');
    expect(translate('zh-CN', 'overview.hero.personalTitle', { win: '5H' })).toBe('个人可用 · 5H');
    expect(translate('en', 'overview.hero.personalTitle', { win: '7D' })).toBe('Personal · 7D');
    expect(translate('zh-CN', 'overview.hero.groupPoolTitle', { win: '5H' })).toBe('全池水位 · 5H');
    expect(translate('en', 'overview.hero.groupPoolTitle', { win: '7D' })).toBe('Shared Pool · 7D');
    expect(translate('zh-CN', 'overview.hero.poolShare')).toBe('占全池');
    expect(translate('en', 'overview.hero.poolShare')).toBe('Of pool');
    expect(translate('zh-CN', 'nav.sectionGroupAdmin')).toBe('家庭组管理');
    expect(translate('en', 'nav.sectionGroupAdmin')).toBe('Family Group');
    expect(translate('zh-CN', 'nav.sectionGlobal')).toBe('全局');
    expect(translate('en', 'nav.sectionGlobal')).toBe('Global');
    expect(translate('zh-CN', 'nav.people')).toBe('人员管理');
    expect(translate('en', 'nav.people')).toBe('People');
    expect(translate('zh-CN', 'nav.groupDevices')).toBe('成员设备');
    expect(translate('en', 'nav.groupDevices')).toBe('Member Devices');
    expect(translate('zh-CN', 'sidebar.shareBadgeFull', { pct: '16.7%' })).toBe('占比 16.7%');
    expect(translate('en', 'sidebar.shareBadgeFull', { pct: '16.7%' })).toBe('Share 16.7%');
    expect(translate('zh-CN', 'sidebar.shareBadgeTitle', { pct: '16.7%' })).toBe(
      '当前家庭组配额占比 16.7%（5H 与 7D 共用）',
    );
    expect(translate('en', 'sidebar.shareBadgeTitle', { pct: '16.7%' })).toBe(
      'Family quota share: 16.7% (applies to 5H & 7D)',
    );
    expect(translate('zh-CN', 'sidebar.shareBadgePaused')).toBe('已暂停');
    expect(translate('en', 'sidebar.shareBadgePaused')).toBe('Paused');
    expect(translate('zh-CN', 'events.table.tokens')).toBe('Token（输入 / 缓读 / 输出）');
    expect(translate('en', 'events.table.tokens')).toBe('Tokens (Input / Cache / Output)');
    expect(
      translate('zh-CN', 'events.mobileTokens', { input: '1K', cache: '2K', output: '300' }),
    ).toBe('输入 1K · 缓读 2K · 输出 300');
    expect(
      translate('zh-CN', 'events.mobileTokensWithWrite', {
        input: '1K',
        cache: '2K',
        output: '300',
        write: '50',
      }),
    ).toBe('输入 1K · 缓读 2K · 输出 300 · 缓写 50');
    expect(translate('zh-CN', 'breakdown.kpi.share7dUsed', { pct: '42.3' })).toBe(
      '7D 份额已用 42.3%',
    );
    expect(translate('en', 'breakdown.kpi.share7dUsed', { pct: '42.3' })).toBe(
      '7D share used 42.3%',
    );
    expect(translate('zh-CN', 'breakdown.kpi.share7dAgreedTip', { pct: '16.7%' })).toBe(
      '约定份额 16.7%',
    );
    expect(translate('en', 'breakdown.kpi.share7dAgreedTip', { pct: '16.7%' })).toBe(
      'Agreed share 16.7%',
    );
    expect(translate('zh-CN', 'header.group.emptyLabel')).toBe('暂无家庭组');
    expect(translate('en', 'header.group.emptyLabel')).toBe('No groups');
    expect(translate('zh-CN', 'header.group.emptyListHint')).toBe('暂无活跃家庭组，点击下方新建');
    expect(translate('en', 'header.group.emptyListHint')).toBe('No active groups yet');
    expect(translate('zh-CN', 'header.group.switchEmptyAria')).toBe('管理家庭组（当前暂无家庭组）');
    expect(translate('en', 'header.group.switchEmptyAria')).toBe('Manage family groups (none yet)');
    expect(translate('zh-CN', 'overview.hero.windowQuota')).toBe('本窗计额');
    expect(translate('en', 'overview.hero.windowQuota')).toBe('Window quota');
    expect(translate('zh-CN', 'overview.hero.notePoolSqueezed')).toBe(
      '全组共享池剩余偏紧，当前可用额度受全池余量限制。',
    );
    expect(translate('en', 'overview.hero.notePoolSqueezed')).toBe(
      'Shared pool remaining is tight; available quota is pool-constrained.',
    );
    expect(translate('zh-CN', 'overview.hero.notePoolSqueezedUncertain')).toBe(
      '受全池余量限制（含尚未同步或接入前差额），可用额已收紧。',
    );
    expect(translate('en', 'overview.hero.notePoolSqueezedUncertain')).toBe(
      'Constrained by shared pool remaining (including pre-trust or syncing gap).',
    );
    expect(translate('zh-CN', 'overview.hero.notePoolSqueezed5h')).toBe(
      '受 7D 可用余量限制，当前 5H 额度同步收紧。',
    );
    expect(translate('en', 'overview.hero.notePoolSqueezed5h')).toBe(
      'Capped by 7D remaining; 5H headroom narrowed accordingly.',
    );
    expect(translate('zh-CN', 'overview.hero.notePoolSqueezed5hUncertain')).toBe(
      '受 7D 余量限制（含尚未同步或接入前差额），5H 同步收紧。',
    );
    expect(translate('en', 'overview.hero.notePoolSqueezed5hUncertain')).toBe(
      'Capped by 7D remaining (including pre-trust or syncing gap).',
    );
    expect(translate('zh-CN', 'overview.hero.gapNotJoined', { count: 2 })).toBe('还有 2 人未接入');
    expect(translate('en', 'overview.hero.gapNotJoined', { count: 2 })).toBe(
      '2 members not joined',
    );
    expect(translate('zh-CN', 'settings.caps.recalibrate')).toBe('重新学习');
    expect(translate('en', 'settings.caps.recalibrate')).toBe('Relearn');
    expect(translate('zh-CN', 'settings.caps.howItWorksToggle')).toBe('这个数怎么来的？');
    expect(translate('en', 'settings.caps.howItWorksToggle')).toBe('How this estimate works');

    // Removed Calibration v1/v2 / manual-override / legacy keys must stay absent
    const allKeys = new Set(Object.keys(zhMessages));
    for (const removed of [
      'overview.capSource.preset',
      'overview.capSource.autoMedian',
      'overview.capSource.adminOverride',
      'overview.hero.unexplained',
      'overview.hero.unexplainedLegend',
      'overview.hero.unexplainedDelta',
      'settings.caps.colSource',
      'settings.caps.sourcePreset',
      'settings.caps.sourceAutoMedian',
      'settings.caps.sourceManual',
      'settings.caps.estimateValue',
      'settings.caps.diagRhoLabel',
      'settings.caps.diagRhoEnabled',
      'settings.caps.diagRhoInsufficient',
      'settings.caps.diagRhoUnstable',
      'settings.caps.save',
      'settings.caps.capInvalid',
      'settings.caps.capAria',
      'settings.caps.capUpdatedToast',
      'settings.caps.capUpdateFailed',
    ]) {
      expect(allKeys.has(removed)).toBe(false);
    }
  });
});
