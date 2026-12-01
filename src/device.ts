import { DeviceIdentity, DevicePoolState, Env } from './types';
import { UpstreamClient, StatusError } from './client';

export const DEVICE_POOL_KEY = 'chatgpt_device_pool';
/**
 * Default pool capacity. Each device serves at most DEFAULT_MAX_DEVICE_USES
 * requests, so 50 devices carry ~500 concurrent-ish uses of headroom before
 * any device has to be retired.
 */
export const DEFAULT_POOL_SIZE = 50;
export const DEFAULT_MAX_DEVICE_USES = 10;
/**
 * L1 (in-isolate) cache lifetime for the pool snapshot. Kept short on purpose:
 * the snapshot is written back whole, so two isolates caching for long
 * windows both overwrite each other's device bookkeeping (lost updates).
 */
export const DEFAULT_L1_TTL_MS = 5_000; // 5 seconds

/** Resolves the per-device request limit from `env.DEVICE_MAX_USES` (default 10). */
export function resolveMaxDeviceUses(env?: Env): number {
  const configured = env?.DEVICE_MAX_USES ? parseInt(env.DEVICE_MAX_USES, 10) : DEFAULT_MAX_DEVICE_USES;
  return isNaN(configured) || configured < 1 ? DEFAULT_MAX_DEVICE_USES : configured;
}

/** Resolves the pool capacity from `env.DEVICE_POOL_SIZE` (default 50). */
export function resolvePoolSize(env?: Env): number {
  const configured = env?.DEVICE_POOL_SIZE ? parseInt(env.DEVICE_POOL_SIZE, 10) : DEFAULT_POOL_SIZE;
  return isNaN(configured) || configured < 1 ? DEFAULT_POOL_SIZE : configured;
}

/**
 * Helper to select an eviction candidate when the pool is at capacity.
 * Ported from Go pickEvictionCandidate in auto_provision.go:
 * 1. If preferId is specified and found, evict it.
 * 2. Next evict any device that already reached maxUses (highest useCount first).
 * 3. Else pick candidate with longest cooldownUntil in the future.
 * 4. Fallback: candidate with oldest lastUsedAt.
 */
export function pickEvictionIndex(
  devices: DeviceIdentity[],
  preferId?: string,
  maxUses: number = DEFAULT_MAX_DEVICE_USES
): number {
  if (preferId) {
    const idx = devices.findIndex((d) => d.id === preferId);
    if (idx !== -1) return idx;
  }

  let exhaustedIdx = -1;
  let maxExhaustedUses = -1;
  for (let i = 0; i < devices.length; i++) {
    const uses = devices[i].useCount || 0;
    if (uses >= maxUses && uses > maxExhaustedUses) {
      maxExhaustedUses = uses;
      exhaustedIdx = i;
    }
  }
  if (exhaustedIdx !== -1) {
    return exhaustedIdx;
  }

  const now = Date.now();
  let maxCooldownIdx = -1;
  let maxCooldown = -1;
  for (let i = 0; i < devices.length; i++) {
    const cd = devices[i].cooldownUntil || 0;
    if (cd > now && cd > maxCooldown) {
      maxCooldown = cd;
      maxCooldownIdx = i;
    }
  }
  if (maxCooldownIdx !== -1) {
    return maxCooldownIdx;
  }

  let oldestIdx = 0;
  let oldestTime = Infinity;
  for (let i = 0; i < devices.length; i++) {
    const t = devices[i].lastUsedAt || 0;
    if (t < oldestTime) {
      oldestTime = t;
      oldestIdx = i;
    }
  }
  return oldestIdx;
}

/**
 * Per-request device selection hints for `getHealthyDevice`.
 *
 * The default policy is LRU (oldest `lastUsedAt` first), which spreads traffic
 * and is right for first attempts. A RETRY is different: the device that just
 * failed is usually a well-used one, and the LRU rotation hands out exactly
 * those. `preferLowUse` therefore picks the uncooled device with the lowest
 * `useCount` instead — a fresh identity is the cheapest way to give the retry a
 * genuinely different upstream session without spending another attempt.
 */
export interface DeviceSelectionOptions {
  /** Lowest-`useCount` uncooled device instead of the LRU-oldest one. */
  preferLowUse?: boolean;
  /** Device id to skip: the identity that just failed this client request. */
  excludeId?: string;
}

export class DeviceManager {
  private cachedPool: DevicePoolState | null = null;
  private cacheExpiresAt: number = 0;
  private readonly l1TtlMs: number;
  private mutex: Promise<void> = Promise.resolve();

  constructor(l1TtlMs: number = DEFAULT_L1_TTL_MS) {
    this.l1TtlMs = l1TtlMs;
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    let release: () => void;
    const nextLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const currentLock = this.mutex;
    this.mutex = nextLock;

    try {
      await currentLock;
      return await fn();
    } finally {
      release!();
    }
  }

  clearCache(): void {
    this.cachedPool = null;
    this.cacheExpiresAt = 0;
  }

  async getPool(env: Env): Promise<DevicePoolState> {
    const now = Date.now();
    if (this.cachedPool && now < this.cacheExpiresAt) {
      return JSON.parse(JSON.stringify(this.cachedPool));
    }

    if (env.CHATGPT_KV) {
      const raw = await env.CHATGPT_KV.get(DEVICE_POOL_KEY, 'json');
      if (raw && typeof raw === 'object' && Array.isArray((raw as any).devices)) {
        const state = raw as DevicePoolState;
        this.cachedPool = state;
        this.cacheExpiresAt = now + this.l1TtlMs;
        return JSON.parse(JSON.stringify(state));
      }
    }

    const emptyState: DevicePoolState = {
      devices: [],
      lastUpdated: now,
    };
    this.cachedPool = emptyState;
    this.cacheExpiresAt = now + this.l1TtlMs;
    return JSON.parse(JSON.stringify(emptyState));
  }

  /**
   * Persists the pool. The KV write is best-effort on purpose: a device-pool
   * persistence hiccup must never fail (or hang) the chat request that
   * triggered it, so the L1 snapshot is updated first and a KV rejection is
   * swallowed. The cost of a lost write is bounded — the next isolate to read
   * KV simply sees a slightly staler pool and re-reconciles it to poolSize.
   */
  async savePool(env: Env, state: DevicePoolState): Promise<void> {
    state.lastUpdated = Date.now();
    const copy = JSON.parse(JSON.stringify(state));
    // L1 first: the booking (useCount/lastUsedAt/sentinel) is what the live
    // request depends on, and it must survive a KV failure.
    this.cachedPool = copy;
    this.cacheExpiresAt = Date.now() + this.l1TtlMs;
    if (env.CHATGPT_KV) {
      try {
        await env.CHATGPT_KV.put(DEVICE_POOL_KEY, JSON.stringify(copy));
      } catch {
        // Best-effort persistence: keep serving from L1.
      }
    }
  }

  /**
   * Reconciles the device pool to match the configured DEVICE_POOL_SIZE:
   * - Top up with fresh UUIDs if below poolSize.
   * - Prune surplus devices if above poolSize (pruning cooled/stale candidates first).
   */
  reconcilePoolSize(state: DevicePoolState, poolSize: number): boolean {
    let modified = false;

    // Prune surplus if over capacity
    while (state.devices.length > poolSize) {
      const victimIdx = pickEvictionIndex(state.devices);
      state.devices.splice(victimIdx, 1);
      modified = true;
    }

    // Top up if under capacity
    while (state.devices.length < poolSize) {
      state.devices.push({
        id: crypto.randomUUID(),
      });
      modified = true;
    }

    return modified;
  }

  /**
   * Selects a healthy uncooled device identity using Round-Robin (LRU).
   * Evicts any device that already reached `DEVICE_MAX_USES` (default 10)
   * before selection so the upstream 10-turn guest downgrade is avoided.
   * Automatically refreshes sentinel token if missing or expiring within 60s.
   * If all devices are cooled down, provisions a fresh identity to recover immediately.
   */
  async getHealthyDevice(
    env: Env,
    client: UpstreamClient,
    opts?: DeviceSelectionOptions
  ): Promise<DeviceIdentity> {
    return await this.withLock(async () => {
      const state = await this.getPool(env);
      const poolSize = resolvePoolSize(env);
      const maxUses = resolveMaxDeviceUses(env);

      // Evict devices that already reached maxUses before selecting a device.
      const beforeCount = state.devices.length;
      state.devices = state.devices.filter((d) => (d.useCount || 0) < maxUses);
      let modified = state.devices.length !== beforeCount;
      if (this.reconcilePoolSize(state, poolSize)) {
        modified = true;
      }

      const now = Date.now();
      const nowSec = Math.floor(now / 1000);

      // Finds uncooled devices (cooldownUntil <= Date.now() or not set). The
      // excluded id (the device that just failed this request) is dropped: a
      // retry must not re-enter the same upstream session.
      const uncooled = state.devices.filter(
        (d) => (!d.cooldownUntil || d.cooldownUntil <= now) && d.id !== opts?.excludeId
      );

      let device: DeviceIdentity;

      if (uncooled.length === 0) {
        // No usable device (all cooled down, or only the excluded one): evict
        // the worst candidate and provision a replacement so the caller still
        // gets a genuinely fresh identity.
        device = {
          id: crypto.randomUUID(),
        };
        const victimIdx = pickEvictionIndex(state.devices, undefined, maxUses);
        state.devices.splice(victimIdx, 1);
        state.devices.push(device);
        modified = true;
      } else if (opts?.preferLowUse) {
        // Retry path: a fresh / low-use identity is what makes attempt 2 a
        // different upstream session. Tie-break on lastUsedAt so equally fresh
        // devices still rotate.
        uncooled.sort(
          (a, b) => (a.useCount || 0) - (b.useCount || 0) || (a.lastUsedAt || 0) - (b.lastUsedAt || 0)
        );
        device = uncooled[0];
      } else {
        // Round-Robin / LRU rotation among healthy devices:
        // Sort by lastUsedAt ascending so traffic is evenly distributed across KV devices
        uncooled.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
        device = uncooled[0];
      }

      // Checks sentinel token: if missing or expiring within 60 seconds (expiry <= now + 60)
      const needsSentinel =
        !device.sentinelToken ||
        device.sentinelExpiry === undefined ||
        device.sentinelExpiry <= nowSec + 60;

      if (needsSentinel) {
        const { token, expiry } = await client.sentinel(device.id);
        device.sentinelToken = token;
        device.sentinelExpiry = expiry;
        modified = true;
      }

      const maxLastUsed = state.devices.reduce((max, d) => Math.max(max, d.lastUsedAt || 0), 0);
      device.lastUsedAt = Math.max(now, maxLastUsed + 1);
      device.useCount = (device.useCount || 0) + 1;
      modified = true;

      if (modified) {
        await this.savePool(env, state);
      }

      return { ...device };
    });
  }

  /**
   * Immediately retires a specific device (e.g. when upstream reports
   * `model_limits` or silently downgrades to `-mini`) and replaces it with
   * a fresh UUID. No-ops safely if the device was already evicted.
   */
  async retireDevice(env: Env, deviceId: string): Promise<boolean> {
    if (!deviceId) return false;
    return await this.withLock(async () => {
      const state = await this.getPool(env);
      const poolSize = resolvePoolSize(env);

      const idx = state.devices.findIndex((d) => d.id === deviceId);
      if (idx === -1) {
        return false;
      }

      state.devices.splice(idx, 1);
      state.devices.push({ id: crypto.randomUUID() });
      this.reconcilePoolSize(state, poolSize);
      await this.savePool(env, state);
      return true;
    });
  }

  /**
   * Reports an upstream 429 or 403 error.
   * Matches Go auto_provision.go behavior:
   * 1. Evicts the rate-limited candidate if still in the pool (keeping pool bounded to poolSize).
   * 2. Provisions a fresh replacement device so pool has active capacity.
   * 3. Saves updated pool to KV and updates memory cache.
   */
  async reportCooldown(env: Env, deviceId: string, error: StatusError): Promise<void> {
    return await this.withLock(async () => {
      const state = await this.getPool(env);
      const poolSize = resolvePoolSize(env);

      const idx = state.devices.findIndex((d) => d.id === deviceId);
      if (idx !== -1) {
        state.devices.splice(idx, 1);
        state.devices.push({ id: crypto.randomUUID() });
      }

      // Reconcile to ensure pool size is strictly bounded (tops up if below poolSize).
      this.reconcilePoolSize(state, poolSize);

      await this.savePool(env, state);
    });
  }
}

export const deviceManager = new DeviceManager();
