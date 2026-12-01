import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  DeviceManager,
  DEVICE_POOL_KEY,
  DEFAULT_POOL_SIZE,
  DEFAULT_MAX_DEVICE_USES,
  DEFAULT_L1_TTL_MS,
  resolveMaxDeviceUses,
  resolvePoolSize,
} from './device';
import { UpstreamClient, StatusError } from './client';
import type { Env, DevicePoolState } from './types';

class MockKVNamespace {
  public store = new Map<string, string>();
  public getCalls = 0;
  public putCalls = 0;

  async get(key: string, type?: string): Promise<any> {
    this.getCalls++;
    const val = this.store.get(key);
    if (val === undefined) return null;
    if (type === 'json') {
      try {
        return JSON.parse(val);
      } catch {
        return null;
      }
    }
    return val;
  }

  async put(key: string, value: any): Promise<void> {
    this.putCalls++;
    this.store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
  }
}

class MockUpstreamClient extends UpstreamClient {
  public sentinelCalls: string[] = [];
  public mockSentinelResponse: ((deviceId: string) => Promise<{ token: string; expiry: number }>) | null = null;

  constructor() {
    super('http://mock');
  }

  async sentinel(deviceId: string): Promise<{ token: string; expiry: number }> {
    this.sentinelCalls.push(deviceId);
    if (this.mockSentinelResponse) {
      return await this.mockSentinelResponse(deviceId);
    }
    return {
      token: `sentinel-for-${deviceId}`,
      expiry: Math.floor(Date.now() / 1000) + 540,
    };
  }
}

describe('DeviceManager', () => {
  let mockKV: MockKVNamespace;
  let env: Env;
  let client: MockUpstreamClient;
  let manager: DeviceManager;

  beforeEach(() => {
    mockKV = new MockKVNamespace();
    env = {
      CHATGPT_KV: mockKV as any,
    };
    client = new MockUpstreamClient();
    manager = new DeviceManager(20_000);
  });

  describe('Device pool initialization & capacity bounds', () => {
    it('initializes default pool size when KV is empty and bounds size', async () => {
      const dev = await manager.getHealthyDevice(env, client);
      expect(dev.id).toBeDefined();
      expect(dev.sentinelToken).toBe(`sentinel-for-${dev.id}`);

      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(DEFAULT_POOL_SIZE);
      expect(pool.devices.map((d) => d.id)).toContain(dev.id);
    });

    it('respects custom DEVICE_POOL_SIZE', async () => {
      env.DEVICE_POOL_SIZE = '5';
      const dev = await manager.getHealthyDevice(env, client);
      expect(dev.id).toBeDefined();

      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(5);
    });

    it('prunes surplus devices down to DEVICE_POOL_SIZE if pool is over capacity', async () => {
      // Seed KV with 5 devices
      const seedState: DevicePoolState = {
        devices: [
          { id: 'dev-1', lastUsedAt: 100 },
          { id: 'dev-2', lastUsedAt: 200 },
          { id: 'dev-3', lastUsedAt: 300 },
          { id: 'dev-4', lastUsedAt: 400 },
          { id: 'dev-5', lastUsedAt: 500 },
        ],
        lastUpdated: Date.now(),
      };
      await mockKV.put(DEVICE_POOL_KEY, seedState);

      env.DEVICE_POOL_SIZE = '3';
      await manager.getHealthyDevice(env, client);

      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(3);
    });
  });

  describe('Round-Robin rotation and Sentinel Token caching', () => {
    it('rotates across healthy devices using round-robin', async () => {
      env.DEVICE_POOL_SIZE = '3';
      const dev1 = await manager.getHealthyDevice(env, client);
      const dev2 = await manager.getHealthyDevice(env, client);
      const dev3 = await manager.getHealthyDevice(env, client);
      const dev4 = await manager.getHealthyDevice(env, client);

      // Should visit all 3 distinct devices
      const ids = new Set([dev1.id, dev2.id, dev3.id]);
      expect(ids.size).toBe(3);

      // 4th request cycles back to the first device
      expect(dev4.id).toBe(dev1.id);
    });

    it('reuses cached sentinel tokens when valid', async () => {
      env.DEVICE_POOL_SIZE = '3';
      await manager.getHealthyDevice(env, client); // dev1
      await manager.getHealthyDevice(env, client); // dev2
      await manager.getHealthyDevice(env, client); // dev3
      expect(client.sentinelCalls).toHaveLength(3);

      // Cycle through again: all 3 tokens are still valid, so 0 additional sentinel calls
      await manager.getHealthyDevice(env, client);
      await manager.getHealthyDevice(env, client);
      await manager.getHealthyDevice(env, client);
      expect(client.sentinelCalls).toHaveLength(3);
    });

    it('refreshes sentinel token when expiring within 60 seconds', async () => {
      const dev1 = await manager.getHealthyDevice(env, client);
      expect(client.sentinelCalls).toHaveLength(1);

      // Mutate device in pool so expiry is in 30 seconds
      const pool = await manager.getPool(env);
      const target = pool.devices.find((d) => d.id === dev1.id)!;
      target.sentinelExpiry = Math.floor(Date.now() / 1000) + 30;
      target.lastUsedAt = 0; // make it next candidate
      await manager.savePool(env, pool);

      client.mockSentinelResponse = async (deviceId) => ({
        token: `refreshed-token-for-${deviceId}`,
        expiry: Math.floor(Date.now() / 1000) + 600,
      });

      const devRefreshed = await manager.getHealthyDevice(env, client);
      expect(devRefreshed.id).toBe(dev1.id);
      expect(devRefreshed.sentinelToken).toBe(`refreshed-token-for-${dev1.id}`);
      expect(client.sentinelCalls).toHaveLength(2);
    });
  });

  describe('Cooldown reporting and Eviction (Strict Pool Size Cap)', () => {
    it('evicts rate-limited device on 429 and keeps pool strictly at DEVICE_POOL_SIZE', async () => {
      env.DEVICE_POOL_SIZE = '3';
      const dev1 = await manager.getHealthyDevice(env, client);
      const poolBefore = await manager.getPool(env);
      expect(poolBefore.devices).toHaveLength(3);

      // Report 429 on dev1
      const error429 = new StatusError('conversation', 429, 'Too Many Requests', 15_000);
      await manager.reportCooldown(env, dev1.id, error429);

      const poolAfter = await manager.getPool(env);
      // Pool size strictly capped at 3
      expect(poolAfter.devices).toHaveLength(3);
      // dev1 was evicted
      expect(poolAfter.devices.map((d) => d.id)).not.toContain(dev1.id);
    });

    it('evicts 403 device and provisions fresh replacement', async () => {
      env.DEVICE_POOL_SIZE = '3';
      const dev1 = await manager.getHealthyDevice(env, client);
      const error403 = new StatusError('prepare', 403, 'Forbidden');
      await manager.reportCooldown(env, dev1.id, error403);

      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(3);
      expect(pool.devices.map((d) => d.id)).not.toContain(dev1.id);
    });

    it('recovers immediately when all devices are cooled down by evicting and provisioning', async () => {
      env.DEVICE_POOL_SIZE = '3';
      // Seed pool where all devices are cooled
      const seedState: DevicePoolState = {
        devices: [
          { id: 'cool-1', cooldownUntil: Date.now() + 60_000 },
          { id: 'cool-2', cooldownUntil: Date.now() + 60_000 },
          { id: 'cool-3', cooldownUntil: Date.now() + 60_000 },
        ],
        lastUpdated: Date.now(),
      };
      await mockKV.put(DEVICE_POOL_KEY, seedState);

      const freshDev = await manager.getHealthyDevice(env, client);
      expect(freshDev.id).toBeDefined();
      expect(['cool-1', 'cool-2', 'cool-3']).not.toContain(freshDev.id);

      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(3);
    });
  });

  describe('L1 in-isolate memory caching', () => {
    it('uses L1 cache to avoid repeated KV reads within TTL', async () => {
      await manager.getHealthyDevice(env, client);
      const initialGetCalls = mockKV.getCalls;

      // Multiple calls within TTL should use L1 cache and NOT call mockKV.get
      await manager.getHealthyDevice(env, client);
      expect(mockKV.getCalls).toBe(initialGetCalls);
    });

    it('defaults the L1 TTL to 5s so cross-isolate lost updates stay bounded', async () => {
      expect(DEFAULT_L1_TTL_MS).toBe(5_000);
    });

    it('re-reads from KV after cache is cleared', async () => {
      await manager.getHealthyDevice(env, client);
      const initialGetCalls = mockKV.getCalls;

      manager.clearCache();
      await manager.getHealthyDevice(env, client);

      expect(mockKV.getCalls).toBeGreaterThan(initialGetCalls);
    });
  });

  describe('Large pool (default 50) and KV write resilience', () => {
    it('resolves DEVICE_POOL_SIZE to 50 by default and ignores invalid values', () => {
      expect(DEFAULT_POOL_SIZE).toBe(50);
      expect(resolvePoolSize(env)).toBe(50);
      expect(resolvePoolSize({ ...env, DEVICE_POOL_SIZE: '80' })).toBe(80);
      expect(resolvePoolSize({ ...env, DEVICE_POOL_SIZE: '0' })).toBe(50);
      expect(resolvePoolSize({ ...env, DEVICE_POOL_SIZE: '-4' })).toBe(50);
      expect(resolvePoolSize({ ...env, DEVICE_POOL_SIZE: 'abc' })).toBe(50);
    });

    it('fills the default pool to 50 devices on the first checkout', async () => {
      const dev = await manager.getHealthyDevice(env, client);
      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(50);
      expect(new Set(pool.devices.map((d) => d.id)).size).toBe(50);
      expect(pool.devices.map((d) => d.id)).toContain(dev.id);
    });

    it('keeps the serialized pool payload orders of magnitude below the KV value limit', async () => {
      await manager.getHealthyDevice(env, client);
      const raw = mockKV.store.get(DEVICE_POOL_KEY)!;
      // 25 MiB is the Cloudflare KV value ceiling; 50 devices with sentinels is ~10 KiB.
      expect(raw.length).toBeLessThan(64 * 1024);
    });

    it('tops the pool back up to 50 after a 429 eviction', async () => {
      const dev = await manager.getHealthyDevice(env, client);
      await manager.reportCooldown(env, dev.id, new StatusError('conversation', 429, 'limit'));
      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(50);
      expect(pool.devices.map((d) => d.id)).not.toContain(dev.id);
    });

    it('survives a KV put rejection without throwing into getHealthyDevice', async () => {
      mockKV.put = async () => {
        throw new Error('KV write failed');
      };

      const dev = await manager.getHealthyDevice(env, client);
      expect(dev.id).toBeDefined();
      expect(dev.sentinelToken).toBe(`sentinel-for-${dev.id}`);
      // The L1 snapshot still reflects the booking that just happened.
      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(50);
      const booked = pool.devices.find((d) => d.id === dev.id)!;
      expect(booked.useCount).toBe(1);
    });

    it('survives a KV put rejection in retireDevice and reportCooldown', async () => {
      const dev = await manager.getHealthyDevice(env, client);
      mockKV.put = async () => {
        throw new Error('KV write failed');
      };

      await expect(manager.retireDevice(env, dev.id)).resolves.toBe(true);
      await expect(
        manager.reportCooldown(env, dev.id, new StatusError('conversation', 429, 'limit'))
      ).resolves.toBeUndefined();

      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(50);
      expect(pool.devices.map((d) => d.id)).not.toContain(dev.id);
    });
  });

  describe('Per-device usage cap (DEVICE_MAX_USES) and retireDevice', () => {
    it('resolves DEVICE_MAX_USES with default 10 and ignores invalid values', () => {
      expect(resolveMaxDeviceUses(env)).toBe(DEFAULT_MAX_DEVICE_USES);
      expect(resolveMaxDeviceUses({ ...env, DEVICE_MAX_USES: '5' })).toBe(5);
      expect(resolveMaxDeviceUses({ ...env, DEVICE_MAX_USES: '0' })).toBe(DEFAULT_MAX_DEVICE_USES);
      expect(resolveMaxDeviceUses({ ...env, DEVICE_MAX_USES: 'abc' })).toBe(DEFAULT_MAX_DEVICE_USES);
    });

    it('increments useCount up to 10 and automatically replaces device on the 11th request', async () => {
      env.DEVICE_POOL_SIZE = '1';
      const seenIds: string[] = [];
      for (let i = 1; i <= 10; i++) {
        const d = await manager.getHealthyDevice(env, client);
        seenIds.push(d.id);
        expect(d.useCount).toBe(i);
      }
      expect(new Set(seenIds).size).toBe(1);

      const d11 = await manager.getHealthyDevice(env, client);
      expect(d11.id).not.toBe(seenIds[0]);
      expect(d11.useCount).toBe(1);

      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(1);
      expect(pool.devices[0].id).toBe(d11.id);
    });

    it('respects custom DEVICE_MAX_USES override across a multi-device pool', async () => {
      env.DEVICE_POOL_SIZE = '2';
      env.DEVICE_MAX_USES = '2';
      const d1 = await manager.getHealthyDevice(env, client);
      const d2 = await manager.getHealthyDevice(env, client);
      const d3 = await manager.getHealthyDevice(env, client);
      // d1 hit maxUses=2 on d3, so d4 evicts d1 and immediately picks replacement C.
      const d4 = await manager.getHealthyDevice(env, client);
      const d5 = await manager.getHealthyDevice(env, client);
      // d2 hit maxUses=2 on d5, so d6 evicts d2 and immediately picks replacement D.
      const d6 = await manager.getHealthyDevice(env, client);

      expect(d1.id).not.toBe(d2.id);
      expect(d3.id).toBe(d1.id);
      expect(d3.useCount).toBe(2);
      expect(d5.id).toBe(d2.id);
      expect(d5.useCount).toBe(2);

      expect([d1.id, d2.id]).not.toContain(d4.id);
      expect([d1.id, d2.id]).not.toContain(d6.id);
      expect(d4.id).not.toBe(d6.id);
      expect(d4.useCount).toBe(1);
      expect(d6.useCount).toBe(1);
    });

    it('evicts pre-seeded exhausted devices automatically on next checkout', async () => {
      env.DEVICE_POOL_SIZE = '2';
      await mockKV.put(DEVICE_POOL_KEY, {
        devices: [
          { id: 'old-exhausted', useCount: 10, lastUsedAt: 1 },
          { id: 'healthy-one', useCount: 3, lastUsedAt: 100 },
        ],
        lastUpdated: Date.now(),
      });

      const dev1 = await manager.getHealthyDevice(env, client);
      expect(dev1.id).not.toBe('old-exhausted');
      const pool = await manager.getPool(env);
      expect(pool.devices.map((d) => d.id)).not.toContain('old-exhausted');
      expect(pool.devices).toHaveLength(2);
    });

    it('retireDevice evicts the specified device and is a safe no-op if already gone', async () => {
      env.DEVICE_POOL_SIZE = '2';
      const d1 = await manager.getHealthyDevice(env, client);
      const d2 = await manager.getHealthyDevice(env, client);

      const retired = await manager.retireDevice(env, d1.id);
      expect(retired).toBe(true);
      const poolAfter = await manager.getPool(env);
      expect(poolAfter.devices).toHaveLength(2);
      expect(poolAfter.devices.map((d) => d.id)).not.toContain(d1.id);
      expect(poolAfter.devices.map((d) => d.id)).toContain(d2.id);

      // Already evicted: no innocent device should be harmed.
      const secondTry = await manager.retireDevice(env, d1.id);
      expect(secondTry).toBe(false);
      const poolStill = await manager.getPool(env);
      expect(poolStill.devices.map((d) => d.id)).toEqual(poolAfter.devices.map((d) => d.id));
    });

    it('reportCooldown does not evict an innocent device when target was already evicted', async () => {
      env.DEVICE_POOL_SIZE = '2';
      const d1 = await manager.getHealthyDevice(env, client);
      const d2 = await manager.getHealthyDevice(env, client);
      await manager.retireDevice(env, d1.id);

      await manager.reportCooldown(env, d1.id, new StatusError('conversation', 429, 'limit'));
      const pool = await manager.getPool(env);
      expect(pool.devices).toHaveLength(2);
      expect(pool.devices.map((d) => d.id)).toContain(d2.id);
    });
  });
});

// Gate-(a) root cause: the LRU rotation hands out the OLDEST (highest useCount)
// device, which for a retry means landing on another well-used identity and
// reproducing the same failure. A retry needs a genuinely different upstream
// session — without spending an extra attempt (MAX_UPSTREAM_ATTEMPTS stays 2).
describe('DeviceManager retry selection (preferLowUse / excludeId)', () => {
  let mockKV: MockKVNamespace;
  let env: Env;
  let client: MockUpstreamClient;
  let manager: DeviceManager;

  beforeEach(() => {
    mockKV = new MockKVNamespace();
    env = { CHATGPT_KV: mockKV as any, DEVICE_POOL_SIZE: '4' };
    client = new MockUpstreamClient();
    manager = new DeviceManager(20_000);
  });

  // Pin DEVICE_POOL_SIZE to the seed: the pool is reconciled (topped up with
  // fresh UUIDs) before selection, and a topped-up device would win the
  // low-use sort and hide the policy under test.
  const seed = async (devices: DevicePoolState['devices']) => {
    env = { ...env, DEVICE_POOL_SIZE: String(devices.length) };
    manager.clearCache();
    await mockKV.put(DEVICE_POOL_KEY, { devices, lastUpdated: Date.now() } as DevicePoolState);
  };

  it('picks the lowest useCount device when preferLowUse is set', async () => {
    const now = Date.now();
    await seed([
      { id: 'mid-life', useCount: 7, lastUsedAt: now - 3000 },
      { id: 'well-used', useCount: 9, lastUsedAt: now - 2000 },
      { id: 'fresh', useCount: 0, lastUsedAt: now - 1000 },
    ]);
    const dev = await manager.getHealthyDevice(env, client, { preferLowUse: true });
    expect(dev.id).toBe('fresh');
  });

  it('keeps LRU (oldest first) behaviour for the default policy', async () => {
    const now = Date.now();
    await seed([
      { id: 'mid-life', useCount: 7, lastUsedAt: now - 3000 },
      { id: 'fresh', useCount: 0, lastUsedAt: now - 1000 },
    ]);
    // The default rotation deliberately spreads traffic over the oldest device.
    const dev = await manager.getHealthyDevice(env, client);
    expect(dev.id).toBe('mid-life');
  });

  it('never returns the excluded device, even when it is the lowest-use one', async () => {
    const now = Date.now();
    await seed([
      { id: 'just-failed', useCount: 0, lastUsedAt: now - 5000 },
      { id: 'next-best', useCount: 3, lastUsedAt: now - 1000 },
    ]);
    const dev = await manager.getHealthyDevice(env, client, {
      preferLowUse: true,
      excludeId: 'just-failed',
    });
    expect(dev.id).toBe('next-best');
  });

  it('provisions a fresh identity when the excluded device is the only candidate', async () => {
    await seed([{ id: 'only-device', useCount: 1, lastUsedAt: Date.now() - 1000 }]);
    const dev = await manager.getHealthyDevice(env, client, {
      preferLowUse: true,
      excludeId: 'only-device',
    });
    expect(dev.id).not.toBe('only-device');
    expect(dev.id).toBeDefined();
    // The excluded identity is evicted and replaced, so the pool stays bounded
    // to DEVICE_POOL_SIZE without ever handing back the failed device.
    const pool = await manager.getPool(env);
    expect(pool.devices).toHaveLength(1);
    expect(pool.devices.map((d) => d.id)).not.toContain('only-device');
  });

  it('skips a cooled-down low-use device', async () => {
    const now = Date.now();
    await seed([
      { id: 'fresh-but-cooled', useCount: 0, lastUsedAt: now - 3000, cooldownUntil: now + 60_000 },
      { id: 'usable', useCount: 4, lastUsedAt: now - 1000 },
    ]);
    const dev = await manager.getHealthyDevice(env, client, { preferLowUse: true });
    expect(dev.id).toBe('usable');
  });

  it('breaks a useCount tie on lastUsedAt so equally fresh devices still rotate', async () => {
    const now = Date.now();
    await seed([
      { id: 'fresh-b', useCount: 0, lastUsedAt: now - 1000 },
      { id: 'fresh-a', useCount: 0, lastUsedAt: now - 2000 },
    ]);
    const dev = await manager.getHealthyDevice(env, client, { preferLowUse: true });
    expect(dev.id).toBe('fresh-a');
  });
});
