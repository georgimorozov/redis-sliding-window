import type { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { SlidingWindowLimiter } from '../../../src/index.js';
import { connect, hex } from '../support/server.js';

// Feature level: reset() through the public API on a real server (docs/design.md "Resetting a bucket").
// The integration suite covers scope, outages, databases and ACLs.
describe('reset', () => {
  const clients: Redis[] = [];
  afterAll(() => {
    for (const c of clients) c.disconnect();
  });

  for (const db of [0, 2]) {
    it(`db ${db}: a full bucket is deleted and the next hit is allowed with limit - 1 remaining`, async () => {
      const client = connect({ db });
      clients.push(client);
      const name = `feat-reset-${hex(4)}`;
      const key = `rsw:${name}:60000:x`;
      const l = new SlidingWindowLimiter({
        client,
        name,
        limit: 3,
        windowMs: 60000,
        failMode: 'closed',
      });
      for (let i = 0; i < 3; i += 1) await l.hit('x');
      expect(await l.hit('x')).toMatchObject({ allowed: false, degraded: false });
      await expect(l.reset('x')).resolves.toBeUndefined();
      expect(await client.exists(key)).toBe(0);
      expect(await l.hit('x')).toMatchObject({ allowed: true, remaining: 2, degraded: false });
    });
  }
});
