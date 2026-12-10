import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { RedisCache } from '../../src/infra/cache.js';

const url = process.env.TEST_REDIS_URL;

it.skipIf(!url)('grava e expira valores serializados no Redis real', async () => {
  const cache = await RedisCache.connect(url!);
  const key = `fretewise-test:${randomUUID()}`;
  const value = { offers: [{ price: 1599 }], failures: [] };
  try {
    await vi.waitFor(async () => {
      await cache.set(key, value, 1500);
      expect(await cache.get(key)).toEqual(value);
    }, { timeout: 3000 });
    await cache.set(key, { offers: [] }, 0);
    expect(await cache.get(key)).toEqual(value);
    await vi.waitFor(async () => expect(await cache.get(key)).toBeUndefined(), { timeout: 3000 });
  } finally {
    await cache.close();
  }
});
