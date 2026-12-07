import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SlidingWindowLimiter } from '../../../src/index.js';
import { connect, hex } from '../support/server.js';

// Feature level: a limiter on an ioredis client with a nonzero `db`, through the public API on a real
// server (docs/design.md "Databases (ioredis)"). The integration suite covers bursts, reconnects and ACLs.
describe('databases', () => {
  const clients: Redis[] = [];
  const open = (db: number): Redis => {
    const c = connect({ db });
    clients.push(c);
    return c;
  };
  let db0: Redis;
  let db2: Redis;

  beforeAll(() => {
    db0 = open(0);
    db2 = open(2);
  });

  afterAll(() => {
    for (const c of clients) c.disconnect();
  });

  it('a db 2 limiter allows two hits, denies the third, and writes only to db 2', async () => {
    const name = `feat-db2-${hex(4)}`;
    const key = `rsw:${name}:60000:x`;
    const l = new SlidingWindowLimiter({
      client: open(2),
      name,
      limit: 2,
      windowMs: 60000,
      failMode: 'closed',
    });
    await l.load();
    expect(await l.hit('x')).toMatchObject({ allowed: true, degraded: false });
    expect(await l.hit('x')).toMatchObject({ allowed: true, degraded: false });
    expect(await l.hit('x')).toMatchObject({ allowed: false, degraded: false });
    expect(await db2.zcard(key)).toBe(2);
    expect(await db0.exists(key)).toBe(0);
  });

  it('an invalid db makes load() and hit() throw and leaves a seeded db 0 bucket and TTL alone', async () => {
    const name = `feat-dbbad-${hex(4)}`;
    const key = `rsw:${name}:60000:x`;
    await db0.zadd(key, Date.now() * 1000, 'seed');
    await db0.pexpire(key, 600_000);
    const members = await db0.zrange(key, '0', '-1', 'WITHSCORES');
    const l = new SlidingWindowLimiter({
      client: open(9999),
      name,
      limit: 2,
      windowMs: 60000,
      failMode: 'open',
    });
    await expect(l.load()).rejects.toThrow(/ERR/);
    await expect(l.hit('x')).rejects.toThrow(/ERR/);
    expect(await db0.zrange(key, '0', '-1', 'WITHSCORES')).toEqual(members);
    const ttl = await db0.pttl(key);
    expect(ttl).toBeGreaterThan(590_000);
    expect(ttl).toBeLessThanOrEqual(600_000);
  });
});
