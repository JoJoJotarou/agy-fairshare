import type { RecentEventItem } from '@/types';

const RECENT_EVENTS_CACHE_MAX_ENTRIES = 20;
const RECENT_EVENTS_CURRENT_TTL_MS = 30_000;
const RECENT_EVENTS_HISTORY_TTL_MS = 300_000;

export interface RecentEventsCacheEntry {
  events: RecentEventItem[];
  nextCursor: string | null;
  hasMore: boolean;
  windowSpan: { windowStart: string; windowEnd: string } | null;
  fetchedAt: number;
}

const recentEventsCache = new Map<string, RecentEventsCacheEntry>();

export function clearRecentEventsCache(): void {
  recentEventsCache.clear();
}

export function getRecentEventsCacheEntry(key: string): RecentEventsCacheEntry | undefined {
  return recentEventsCache.get(key);
}

export function getFreshRecentEventsCacheEntry(
  key: string,
  cycle: number,
  nowMs: number = Date.now(),
): RecentEventsCacheEntry | null {
  const entry = recentEventsCache.get(key);
  if (!entry) return null;
  const ttlMs = cycle < 0 ? RECENT_EVENTS_HISTORY_TTL_MS : RECENT_EVENTS_CURRENT_TTL_MS;
  if (nowMs - entry.fetchedAt >= ttlMs) {
    recentEventsCache.delete(key);
    return null;
  }
  return entry;
}

export function setRecentEventsCacheEntry(key: string, entry: RecentEventsCacheEntry): void {
  if (recentEventsCache.has(key)) {
    recentEventsCache.delete(key);
  }
  recentEventsCache.set(key, entry);
  while (recentEventsCache.size > RECENT_EVENTS_CACHE_MAX_ENTRIES) {
    const oldestKey = recentEventsCache.keys().next().value;
    if (oldestKey === undefined) break;
    recentEventsCache.delete(oldestKey);
  }
}
