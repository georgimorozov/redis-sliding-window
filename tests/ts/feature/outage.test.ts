import { Redis } from 'ioredis';
import { afterAll, describe, expect, it } from 'vitest';
import { SlidingWindowLimiter } from '../../../src/index.js';

// Feature level: an outage through the public API (docs/design.md "The callback"): onError gets the
// report, the context and, as its third argument, the client's own error.
describe('outage', () => {
  const clients: Redis[] = [];
  afterAll(() => {
    for (const c of clients) c.disconnect();
  });

  for (const failMode of ['open', 'closed'] as const) {
    it(`fail ${failMode}: a refused port reports the client's error as the third argument`, async () => {
      // Port 1 refuses connections.
      const client = new Redis({
        host: '127.0.0.1',
        port: 1,
        connectTimeout: 1000,
        commandTimeout: 1000,
        maxRetriesPerRequest: 1,
        retryStrategy: () => null,
      });
      client.on('error', () => undefined);
      clients.push(client);
      const calls: unknown[][] = [];
      const l = new SlidingWindowLimiter({
        client,
        name: 'feat-outage',
        limit: 5,
        windowMs: 1000,
        failMode,
        onError: (...args) => {
          calls.push(args);
        },
      });
      expect(await l.hit('user-42')).toMatchObject({
        allowed: failMode === 'open',
        degraded: true,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.[0]).toEqual({
        reason: 'connection',
        message: 'Redis or Valkey unavailable: connection',
      });
      expect(calls[0]?.[1]).toEqual({ name: 'feat-outage', failMode });
      expect(calls[0]?.[2]).toBeInstanceOf(Error);
    });
  }
});
