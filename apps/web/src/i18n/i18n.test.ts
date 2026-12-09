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
    expect(translate('en', 'header.group.memberCount', { count: 4 })).toBe('4 members');
  });
});
