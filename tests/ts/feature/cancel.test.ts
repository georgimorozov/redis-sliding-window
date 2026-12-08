import type { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { SlidingWindowLimiter } from '../../../src/index.js';
import { connect, hex } from '../support/server.js';

// Feature level: cancel() through the public API on a real server (docs/design.md "Cancelling a hit").
// The integration suite covers scope, TTL, stale tokens, outages, databases and ACLs.
describe('cancel', () => {
  const clients: Redis[] = [];
  afterAll(() => {
    for (const c of clients) c.disconnect();
  });

  for (const db of [0, 2]) {
    it(`db ${db}: cancelling an admission frees its slot; the token works once`, async () => {
      const client = connect({ db });
      clients.push(client);
      const name = `feat-cancel-${hex(4)}`;
      const l = new SlidingWindowLimiter({
        client,
        name,
        limit: 1,
        windowMs: 60000,
        failMode: 'closed',
      });
      const admitted = await l.hit('x');
      expect(admitted.token).toMatch(/^[0-9a-f]{32}$/);
      const denied = await l.hit('x');
      expect(denied).toMatchObject({ allowed: false, degraded: false });
      expect(denied.token).toBeUndefined();
      await expect(l.cancel('x', admitted.token!)).resolves.toBe(true);
      await expect(l.cancel('x', admitted.token!)).resolves.toBe(false);
      expect(await l.hit('x')).toMatchObject({ allowed: true, remaining: 0, degraded: false });
    });
  }
});
