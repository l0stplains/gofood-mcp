/** Bounded in-memory TTL cache and serialized upstream rate limiter. */

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

export class TtlCache {
  private readonly defaultTtlMs: number;
  private readonly maxSize: number;
  private readonly entries = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;

  constructor(options?: { defaultTtlSeconds?: number; maxSize?: number }) {
    this.defaultTtlMs = Math.max(0, (options?.defaultTtlSeconds ?? 120) * 1000);
    this.maxSize = Math.max(1, options?.maxSize ?? 256);
  }

  get<T>(key: string): T | undefined {
    if (this.defaultTtlMs <= 0) return undefined;
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    const now = performance.now();
    if (entry.expiresAt <= now) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    // Refresh insertion order so active keys stay hot under LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.value as T;
  }

  set<T>(key: string, value: T, ttlSeconds?: number): void {
    const ttlMs =
      ttlSeconds !== undefined ? Math.max(0, ttlSeconds * 1000) : this.defaultTtlMs;
    if (ttlMs <= 0) return;

    const now = performance.now();
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= now) {
        this.entries.delete(k);
      }
    }

    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxSize) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    this.entries.set(key, { value, expiresAt: now + ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }

  stats(): { size: number; hits: number; misses: number } {
    return { size: this.entries.size, hits: this.hits, misses: this.misses };
  }
}

/** Enforces minimum spacing between upstream calls so agent bursts do not trip WAF limits. */
export class RateLimiter {
  private readonly minIntervalMs: number;
  private lastCallAt: number | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(minIntervalMs = 350) {
    this.minIntervalMs = Math.max(0, minIntervalMs);
  }

  acquire(): Promise<void> {
    if (this.minIntervalMs <= 0) {
      return Promise.resolve();
    }
    const next = this.queue.then(async () => {
      const now = performance.now();
      if (this.lastCallAt !== undefined) {
        const remaining = this.minIntervalMs - (now - this.lastCallAt);
        if (remaining > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, remaining));
        }
      }
      this.lastCallAt = performance.now();
    });
    this.queue = next.catch(() => {});
    return next;
  }
}
