import type { CacheStore } from "./types.js";

interface MemoryEntry {
  value: unknown;
  expiresAt: number;
}

export class MemoryCacheStore implements CacheStore {
  readonly backend = "memory" as const;
  private store = new Map<string, MemoryEntry>();
  private sweptAt = 0;

  constructor(private readonly maxEntries = 200_000) {}

  /** Full: the expired entries go first (looked for once in 10 s), then the oldest. */
  private write(key: string, entry: MemoryEntry): void {
    if (!this.store.has(key) && this.store.size >= this.maxEntries) {
      const now = Date.now();
      if (now - this.sweptAt > 10_000) {
        this.sweptAt = now;
        for (const [k, e] of this.store) if (now > e.expiresAt) this.store.delete(k);
      }
      if (this.store.size >= this.maxEntries) this.store.delete(this.store.keys().next().value!);
    }
    this.store.set(key, entry);
  }

  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return structuredClone(entry.value) as T;
  }

  async set<T>(key: string, value: T, ttlMs?: number): Promise<void> {
    const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : Number.POSITIVE_INFINITY;
    this.write(key, { value: structuredClone(value), expiresAt });
  }

  async add<T>(key: string, value: T, ttlMs?: number): Promise<boolean> {
    // Atomic within Node's single-threaded event loop: no await between the
    // existence check and the write.
    const existing = this.store.get(key);
    if (existing && Date.now() <= existing.expiresAt) return false;
    const expiresAt = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : Number.POSITIVE_INFINITY;
    this.write(key, { value: structuredClone(value), expiresAt });
    return true;
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async clear(): Promise<void> {
    this.store.clear();
  }

  /** Atomic increment: read → +1 → write within the same event-loop tick. */
  async incr(key: string, ttlSec: number): Promise<number> {
    const now = Date.now();
    const entry = this.store.get(key);
    if (entry && now <= entry.expiresAt) {
      // Fenêtre fixe : l'échéance posée à la création n'est pas repoussée.
      const next = (entry.value as number) + 1;
      this.write(key, { value: next, expiresAt: entry.expiresAt });
      return next;
    }
    this.write(key, { value: 1, expiresAt: now + ttlSec * 1000 });
    return 1;
  }

  async consume(key: string, cost: number, limit: number, ttlSec: number): Promise<boolean> {
    if (!Number.isSafeInteger(cost) || cost <= 0 || !Number.isSafeInteger(limit) || limit < 0 || ttlSec <= 0) return false;
    const now = Date.now();
    const entry = this.store.get(key);
    const active = entry && now <= entry.expiresAt ? entry : undefined;
    const current = active?.value === undefined ? 0 : active.value;
    if (!Number.isSafeInteger(current) || (current as number) < 0 || (current as number) + cost > limit) return false;
    this.write(key, {
      value: (current as number) + cost,
      expiresAt: active?.expiresAt ?? now + ttlSec * 1000,
    });
    return true;
  }

  async mget<T>(keys: string[]): Promise<(T | undefined)[]> {
    const now = Date.now();
    return keys.map((key) => {
      const entry = this.store.get(key);
      if (!entry) return undefined;
      if (now > entry.expiresAt) {
        this.store.delete(key);
        return undefined;
      }
      return structuredClone(entry.value) as T;
    });
  }

  async pipeline(ops: Array<{ key: string; value: unknown; ttlMs?: number }>): Promise<number> {
    const now = Date.now();
    for (const op of ops) {
      const expiresAt = op.ttlMs && op.ttlMs > 0 ? now + op.ttlMs : Number.POSITIVE_INFINITY;
      this.write(op.key, { value: structuredClone(op.value), expiresAt });
    }
    return ops.length;
  }
}
