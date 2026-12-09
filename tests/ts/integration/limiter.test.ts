import process from 'node:process';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SlidingWindowLimiter, type FailMode, type LimiterOptions } from '../../../src/index.js';
import { SCRIPT, SCRIPT_SHA } from '../../../src/script.js';
import { connect, hex, host, port, sleep } from '../support/server.js';

// Real-server behavior beyond the vectors (docs/design.md, "Acceptance outcomes for RSW-2", integration).
// Some tests change server-wide state (SCRIPT FLUSH, CLIENT PAUSE, REPLICAOF, busy-reply-threshold), so
// integration files run one at a time (package.json test:integration, --no-file-parallelism).
const MODES: FailMode[] = ['open', 'closed'];

// The script with TIME replaced by ARGV[5] (seconds) and ARGV[6] (microseconds)
// (ARGV[4] is the database, here 0): a fixed clock for the
// boundary tests. The assertion keeps the replacement honest if the script changes.
const TIME_CALL = "redis.call('TIME')";
const FIXED_CLOCK_SCRIPT = SCRIPT.replace(TIME_CALL, '{ARGV[5], ARGV[6]}');

let admin: Redis;
const clients: Redis[] = [];
function client(options: Parameters<typeof connect>[0] = {}): Redis {
  const created = connect(options);
  // ioredis reports connection failures on 'error'; the tests assert on hit() results instead.
  created.on('error', () => undefined);
  clients.push(created);
  return created;
}

function limiter(overrides: Partial<LimiterOptions> = {}) {
  return new SlidingWindowLimiter({
    client: overrides.client ?? admin,
    name: `it-${hex(4)}`,
    limit: 3,
    windowMs: 60000,
    failMode: 'closed',
    prefix: 'rsw-itest:',
    ...overrides,
  });
}

const keyOf = (name: string, windowMs: number, id: string) => `rsw-itest:${name}:${windowMs}:${id}`;
const runScript = (script: string, key: string, ...args: (string | number)[]) =>
  admin.eval(script, 1, key, ...args.map(String)) as Promise<number[]>;

beforeAll(() => {
  admin = connect();
});

afterAll(() => {
  for (const created of clients) created.disconnect();
  admin.disconnect();
});

describe(`the limiter against ${host}:${port}`, () => {
  it('allows exactly 7 of 40 concurrent hits over several connections, leaving 7 members', async () => {
    const pool = Array.from({ length: 8 }, () => client());
    const name = `burst-${hex(4)}`;
    const limiters = pool.map((c) =>
      limiter({ client: c, name, limit: 7, windowMs: 60000, failMode: 'closed' }),
    );
    await limiters[0]!.load();
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => limiters[i % limiters.length]!.hit('burst')),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(7);
    expect(results.every((r) => !r.degraded)).toBe(true);
    expect(await admin.zcard(keyOf(name, 60000, 'burst'))).toBe(7);
  });

  it('prunes an entry exactly windowMs old and counts one 1 ms younger', async () => {
    expect(FIXED_CLOCK_SCRIPT).not.toBe(SCRIPT);
    const key = `rsw-itest:boundary-${hex(4)}:1000:x`;
    const now = 1_800_000_000_000_000; // a fixed server time in microseconds
    await admin.zadd(key, now - 1_000_000, 'exactly-window-old', now - 999_000, 'one-ms-younger');
    await admin.pexpire(key, 60000);
    const seconds = Math.floor(now / 1_000_000);
    const reply = await runScript(FIXED_CLOCK_SCRIPT, key, 1, 1000, hex(16), 0, seconds, 0);
    expect(reply).toEqual([0, 0, 1, 1]);
    expect(await admin.zrange(key, '0', '-1')).toEqual(['one-ms-younger']);
  });

  it('the key expires no earlier than its newest entry ages out, at microsecond precision', async () => {
    // A 1 ms window with the entry scored late in its millisecond: a relative millisecond expiry from the
    // command's own clock could end before the entry's window does.
    const key = `rsw-itest:pexpireat-${hex(4)}:1:x`;
    const seconds = 1_800_000_000; // a fixed server time in the future, so the key is not already expired
    const reply = await runScript(FIXED_CLOCK_SCRIPT, key, 1, 1, hex(16), 0, seconds, 999_999);
    expect(reply).toEqual([1, 0, 0, 1]);
    const scoreUs = seconds * 1_000_000 + 999_999;
    const expiresAtMs = Number(await admin.call('PEXPIRETIME', key));
    expect(expiresAtMs * 1000).toBeGreaterThanOrEqual(scoreUs + 1000);
    expect(expiresAtMs).toBe(Math.ceil(scoreUs / 1000) + 1);
  });

  it('a denied call leaves the TTL unchanged', async () => {
    const name = `ttl-${hex(4)}`;
    const l = limiter({ name, limit: 1 });
    expect((await l.hit('x')).allowed).toBe(true);
    const key = keyOf(name, 60000, 'x');
    await admin.pexpire(key, 30000);
    expect((await l.hit('x')).allowed).toBe(false);
    const ttl = await admin.pttl(key);
    expect(ttl).toBeLessThanOrEqual(30000);
    expect(ttl).toBeGreaterThan(25000);
  });

  it('every key expires windowMs after its newest entry', async () => {
    const name = `expiry-${hex(4)}`;
    const l = limiter({ name, windowMs: 300 });
    await l.hit('x');
    const key = keyOf(name, 300, 'x');
    expect(await admin.pttl(key)).toBeGreaterThan(0);
    expect(await admin.pttl(key)).toBeLessThanOrEqual(301); // rounded up to the next millisecond
    await sleep(400);
    expect(await admin.exists(key)).toBe(0);
  });

  describe('replay (the same nonce)', () => {
    it('counts once within the window: members, score and TTL unchanged', async () => {
      const key = `rsw-itest:replay-${hex(4)}:60000:x`;
      const a = hex(16);
      const b = hex(16);
      expect(await runScript(SCRIPT, key, 3, 60000, a)).toEqual([1, 2, 0, 60000]);
      await sleep(50);
      expect(await runScript(SCRIPT, key, 3, 60000, b)).toEqual([1, 1, 0, 60000]);
      const before = await admin.zrange(key, '0', '-1', 'WITHSCORES');
      await admin.pexpire(key, 50000);
      const replay = await runScript(SCRIPT, key, 3, 60000, a);
      expect(replay.slice(0, 3)).toEqual([1, 1, 0]);
      // resetAfterMs comes from the newest entry (b), not the full window.
      expect(replay[3]).toBeLessThanOrEqual(60000);
      expect(replay[3]).toBeGreaterThan(59000);
      expect(await admin.zrange(key, '0', '-1', 'WITHSCORES')).toEqual(before);
      expect(await admin.pttl(key)).toBeLessThanOrEqual(50000);
    });

    it('in a full bucket a replay is allowed and a new nonce denied', async () => {
      const key = `rsw-itest:replay-full-${hex(4)}:60000:x`;
      const a = hex(16);
      await runScript(SCRIPT, key, 2, 60000, a);
      await runScript(SCRIPT, key, 2, 60000, hex(16));
      expect((await runScript(SCRIPT, key, 2, 60000, a)).slice(0, 3)).toEqual([1, 0, 0]);
      expect((await runScript(SCRIPT, key, 2, 60000, hex(16)))[0]).toBe(0);
      expect(await admin.zcard(key)).toBe(2);
    });

    it('after expiry a resend is a new request', async () => {
      const key = `rsw-itest:replay-expired-${hex(4)}:300:x`;
      const a = hex(16);
      await runScript(SCRIPT, key, 2, 300, a);
      await sleep(400);
      expect(await runScript(SCRIPT, key, 2, 300, a)).toEqual([1, 1, 0, 300]);
      expect(await admin.zcard(key)).toBe(1);
    });
  });

  it('load() leaves the SHA cached; after SCRIPT FLUSH, hit() succeeds through EVAL', async () => {
    const l = limiter();
    await l.load();
    expect(await admin.script('EXISTS', SCRIPT_SHA)).toEqual([1]);
    await admin.script('FLUSH');
    expect(await admin.script('EXISTS', SCRIPT_SHA)).toEqual([0]);
    expect(await l.hit('x')).toMatchObject({ allowed: true, degraded: false });
    // EVAL caches the script again.
    expect(await admin.script('EXISTS', SCRIPT_SHA)).toEqual([1]);
  });

  it('WRONGTYPE throws in both modes without the callback', async () => {
    for (const failMode of MODES) {
      const name = `wrongtype-${hex(4)}`;
      await admin.set(keyOf(name, 60000, 'x'), 'not a sorted set', 'PX', 60000);
      const onError = vi.fn();
      const l = limiter({ name, failMode, onError });
      await expect(l.hit('x')).rejects.toThrow(/^WRONGTYPE/);
      expect(onError).not.toHaveBeenCalled();
    }
  });

  it('BUSY degrades', async () => {
    const original = (await admin.config('GET', 'busy-reply-threshold')) as string[];
    await admin.config('SET', 'busy-reply-threshold', '100');
    try {
      for (const failMode of MODES) {
        const busy = client({ commandTimeout: 5000 });
        const running = busy.eval(
          `local s = redis.call('TIME')
           repeat local t = redis.call('TIME')
           until (t[1] - s[1]) * 1000000 + (t[2] - s[2]) > 1000000
           return 1`,
          0,
        );
        await sleep(300);
        const onError = vi.fn();
        const l = limiter({ client: client(), failMode, onError });
        expect(await l.hit('x')).toMatchObject({ allowed: failMode === 'open', degraded: true });
        expect(onError).toHaveBeenCalledWith(
          { reason: 'BUSY', message: 'Redis or Valkey unavailable: BUSY' },
          expect.objectContaining({ failMode }),
          expect.any(Error),
        );
        await running;
      }
    } finally {
      await admin.config('SET', 'busy-reply-threshold', original[1] ?? '5000');
    }
  });

  it('READONLY degrades', async () => {
    // A replica of an unreachable primary rejects writes; it never syncs, so no data is replaced.
    await admin.call('REPLICAOF', '127.0.0.1', '1');
    try {
      for (const failMode of MODES) {
        const onError = vi.fn();
        const l = limiter({ client: client(), failMode, onError });
        expect(await l.hit('x')).toMatchObject({ allowed: failMode === 'open', degraded: true });
        expect(onError.mock.calls[0]?.[0]).toEqual({
          reason: 'READONLY',
          message: 'Redis or Valkey unavailable: READONLY',
        });
      }
    } finally {
      await admin.call('REPLICAOF', 'NO', 'ONE');
    }
  });

  describe('outages degrade in both modes, with the callback', () => {
    it.each(MODES)('a refused port (fail %s)', async (failMode) => {
      const onError = vi.fn();
      const l = limiter({ client: client({ port: 1 }), failMode, onError });
      const result = await l.hit('x');
      expect(result).toMatchObject({ allowed: failMode === 'open', degraded: true });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toMatchObject({ reason: 'connection' });
      expect(onError.mock.calls[0]?.[2]).toBeInstanceOf(Error);
    });

    it.each(MODES)('a connect timeout (fail %s)', async (failMode) => {
      const onError = vi.fn();
      // 192.0.2.0/24 is TEST-NET-1 (RFC 5737): nothing answers there.
      const c = client({ host: '192.0.2.1', connectTimeout: 300, commandTimeout: 1000 });
      const l = limiter({ client: c, failMode, onError });
      expect(await l.hit('x')).toMatchObject({ allowed: failMode === 'open', degraded: true });
      expect(onError).toHaveBeenCalledTimes(1);
      expect(['connection', 'timeout']).toContain(onError.mock.calls[0]?.[0].reason);
    });

    it.each(MODES)('a lost reply: paused server (fail %s)', async (failMode) => {
      const onError = vi.fn();
      const c = client({ commandTimeout: 300 });
      await c.ping();
      const l = limiter({ client: c, failMode, onError });
      await admin.call('CLIENT', 'PAUSE', '1000', 'ALL');
      try {
        expect(await l.hit('x')).toMatchObject({ allowed: failMode === 'open', degraded: true });
        expect(onError.mock.calls[0]?.[0]).toMatchObject({ reason: 'timeout' });
      } finally {
        await sleep(1100);
      }
    });
  });

  it('200 hits on one client raise total_connections_received by at most 1', async () => {
    const connections = async () => {
      const info = await admin.info('stats');
      return Number(/total_connections_received:(\d+)/.exec(info)?.[1]);
    };
    const before = await connections();
    const l = limiter({ client: client(), limit: 1000 });
    for (let i = 0; i < 200; i += 1) await l.hit('x');
    expect((await connections()) - before).toBeLessThanOrEqual(1);
  });

  describe('credentials', () => {
    const user = `rsw-itest-${hex(4)}`;

    beforeAll(async () => {
      await admin.call('ACL', 'SETUSER', user, 'on', '>right-password', '~*', '+@all');
    });

    afterAll(async () => {
      await admin.call('ACL', 'DELUSER', user);
    });

    it.each(MODES)(
      'a wrong password throws from hit() and load() (fail %s), no callback',
      async (failMode) => {
        const onError = vi.fn();
        const warned = vi.spyOn(process, 'emitWarning');
        for (const call of ['hit', 'load'] as const) {
          const c = client({
            username: user,
            password: 'wrong-password',
            retryStrategy: () => null,
          });
          const l = limiter({ client: c, failMode, onError });
          const run = call === 'hit' ? l.hit('x') : l.load();
          await expect(run).rejects.toThrow(/WRONGPASS/);
        }
        expect(onError).not.toHaveBeenCalled();
        warned.mockRestore();
      },
    );

    it('the right password works', async () => {
      const c = client({ username: user, password: 'right-password' });
      const l = limiter({ client: c });
      await l.load();
      expect(await l.hit('x')).toMatchObject({ allowed: true, degraded: false });
    });
  });

  describe('reset()', () => {
    it('empties a full bucket: the key is gone and the next hit is allowed with limit - 1 left', async () => {
      const name = `reset-${hex(4)}`;
      const l = limiter({ name, limit: 3 });
      for (let i = 0; i < 3; i += 1) await l.hit('2001:db8::1');
      expect((await l.hit('2001:db8::1')).allowed).toBe(false);
      await l.reset('2001:db8::1');
      expect(await admin.exists(keyOf(name, 60000, '2001:db8::1'))).toBe(0);
      expect(await l.hit('2001:db8::1')).toMatchObject({ allowed: true, remaining: 2 });
    });

    it('deletes only that bucket: other identifiers, windows and names survive', async () => {
      const name = `reset-scope-${hex(4)}`;
      const other = `reset-other-${hex(4)}`;
      await limiter({ name }).hit('x');
      await limiter({ name }).hit('y');
      await limiter({ name, windowMs: 1000 }).hit('x');
      await limiter({ name: other }).hit('x');
      await limiter({ name, limit: 99 }).reset('x');
      expect(await admin.exists(keyOf(name, 60000, 'x'))).toBe(0);
      expect(await admin.exists(keyOf(name, 60000, 'y'), keyOf(name, 1000, 'x'))).toBe(2);
      expect(await admin.exists(keyOf(other, 60000, 'x'))).toBe(1);
    });

    it('succeeds on an absent key and removes a wrongly typed value at the bucket key', async () => {
      const name = `reset-absent-${hex(4)}`;
      const l = limiter({ name });
      await l.reset('x');
      await admin.set(keyOf(name, 60000, 'x'), 'not a sorted set');
      await l.reset('x');
      expect(await admin.exists(keyOf(name, 60000, 'x'))).toBe(0);
    });

    it.each(MODES)('throws an outage without the callback (fail %s)', async (failMode) => {
      const onError = vi.fn();
      const l = limiter({ client: client({ port: 1 }), failMode, onError });
      await expect(l.reset('x')).rejects.toThrow();
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('cancel()', () => {
    it('frees the slot: a full bucket admits the next hit, and a second cancel returns false', async () => {
      const name = `cancel-${hex(4)}`;
      const l = limiter({ name, limit: 2 });
      const first = await l.hit('x');
      await l.hit('x');
      expect((await l.hit('x')).allowed).toBe(false);
      await expect(l.cancel('x', first.token!)).resolves.toBe(true);
      await expect(l.cancel('x', first.token!)).resolves.toBe(false);
      expect(await l.hit('x')).toMatchObject({ allowed: true, remaining: 0 });
    });

    it('removes only that entry: sibling hits survive', async () => {
      const name = `cancel-sib-${hex(4)}`;
      const l = limiter({ name, limit: 5 });
      const tokens: string[] = [];
      for (let i = 0; i < 3; i += 1) tokens.push((await l.hit('x')).token!);
      await l.cancel('x', tokens[1]!);
      expect(await admin.zrange(keyOf(name, 60000, 'x'), '0', '-1')).toEqual(
        expect.arrayContaining([tokens[0], tokens[2]]),
      );
      expect(await admin.zcard(keyOf(name, 60000, 'x'))).toBe(2);
    });

    it('a wrong identifier, window or name leaves the original entry', async () => {
      const name = `cancel-scope-${hex(4)}`;
      const { token } = await limiter({ name }).hit('x');
      expect(await limiter({ name }).cancel('y', token!)).toBe(false);
      expect(await limiter({ name, windowMs: 1000 }).cancel('x', token!)).toBe(false);
      expect(await limiter({ name: `other-${hex(4)}` }).cancel('x', token!)).toBe(false);
      expect(await admin.zscore(keyOf(name, 60000, 'x'), token!)).not.toBeNull();
    });

    it('cancelling the last entry deletes the key; cancelling the newest leaves the TTL', async () => {
      const name = `cancel-ttl-${hex(4)}`;
      const key = keyOf(name, 60000, 'x');
      const l = limiter({ name, limit: 5 });
      const a = await l.hit('x');
      const b = await l.hit('x');
      const before = await admin.call('PEXPIRETIME', key);
      await l.cancel('x', b.token!);
      expect(await admin.call('PEXPIRETIME', key)).toBe(before);
      await l.cancel('x', a.token!);
      expect(await admin.exists(key)).toBe(0);
    });

    it('a stale token after reset-then-readmit leaves the new admission', async () => {
      const name = `cancel-reset-${hex(4)}`;
      const l = limiter({ name, limit: 1 });
      const old = await l.hit('x');
      await l.reset('x');
      const fresh = await l.hit('x');
      expect(fresh.allowed).toBe(true);
      expect(await l.cancel('x', old.token!)).toBe(false);
      expect(await admin.zscore(keyOf(name, 60000, 'x'), fresh.token!)).not.toBeNull();
      expect((await l.hit('x')).allowed).toBe(false);
    });

    it('a stale token after expiry-then-readmit leaves the new admission', async () => {
      const name = `cancel-expiry-${hex(4)}`;
      const l = limiter({ name, limit: 1, windowMs: 50 });
      const old = await l.hit('x');
      await sleep(200);
      expect(await admin.exists(keyOf(name, 50, 'x'))).toBe(0);
      const fresh = await l.hit('x');
      expect(fresh.allowed).toBe(true);
      expect(await l.cancel('x', old.token!)).toBe(false);
      expect(await admin.zscore(keyOf(name, 50, 'x'), fresh.token!)).not.toBeNull();
    });

    it.each(MODES)('WRONGTYPE throws without the callback (fail %s)', async (failMode) => {
      const name = `cancel-wrongtype-${hex(4)}`;
      await admin.set(keyOf(name, 60000, 'x'), 'not a sorted set');
      const onError = vi.fn();
      const l = limiter({ name, failMode, onError });
      await expect(l.cancel('x', 'a'.repeat(32))).rejects.toThrow(/WRONGTYPE/);
      expect(onError).not.toHaveBeenCalled();
    });

    it.each(MODES)('throws an outage without the callback (fail %s)', async (failMode) => {
      const onError = vi.fn();
      const l = limiter({ client: client({ port: 1 }), failMode, onError });
      await expect(l.cancel('x', 'a'.repeat(32))).rejects.toThrow();
      expect(onError).not.toHaveBeenCalled();
    });
  });

  describe('databases', () => {
    let db0: Redis;
    let db2: Redis;
    const rswKeys = async (c: Redis) => (await c.keys('rsw-itest:*')).sort();

    beforeAll(() => {
      db0 = client({ db: 0 });
      db2 = client({ db: 2 });
    });

    it('a limiter on db 2 allows and denies there, writing nothing to db 0', async () => {
      const before0 = await rswKeys(db0);
      const name = `db2-${hex(4)}`;
      const l = limiter({ client: client({ db: 2 }), name, limit: 2 });
      await l.load();
      expect((await l.hit('x')).allowed).toBe(true);
      expect((await l.hit('x')).allowed).toBe(true);
      expect(await l.hit('x')).toMatchObject({ allowed: false, degraded: false });
      expect(await db2.zcard(keyOf(name, 60000, 'x'))).toBe(2);
      expect(await db0.exists(keyOf(name, 60000, 'x'))).toBe(0);
      expect(await rswKeys(db0)).toEqual(before0);
    });

    it('allows exactly 7 of 40 concurrent hits on db 2, leaving 7 members there and none in db 0', async () => {
      const name = `db2-burst-${hex(4)}`;
      const limiters = Array.from({ length: 8 }, () =>
        limiter({ client: client({ db: 2 }), name, limit: 7 }),
      );
      await limiters[0]!.load();
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) => limiters[i % limiters.length]!.hit('burst')),
      );
      expect(results.filter((r) => r.allowed)).toHaveLength(7);
      expect(results.every((r) => !r.degraded)).toBe(true);
      expect(await db2.zcard(keyOf(name, 60000, 'burst'))).toBe(7);
      expect(await db0.exists(keyOf(name, 60000, 'burst'))).toBe(0);
    });

    it("the script's SELECT leaves the caller's connection on its own database", async () => {
      const name = `db-iso-${hex(4)}`;
      const shared = client({ db: 0 });
      const onZero = limiter({ client: shared, name }); // sends no ARGV[4], like the PHP package
      const run = (id: string, db: string) =>
        shared.call('EVAL', SCRIPT, 1, keyOf(name, 60000, id), '3', '60000', hex(16), db);
      await run('x', '2');
      expect(await db2.zcard(keyOf(name, 60000, 'x'))).toBe(1);
      await onZero.hit('y');
      await expect(run('z', '9999')).rejects.toThrow(/ERR/);
      await onZero.hit('z');
      expect(await db0.exists(keyOf(name, 60000, 'y'), keyOf(name, 60000, 'z'))).toBe(2);
      expect(await db2.exists(keyOf(name, 60000, 'y'), keyOf(name, 60000, 'z'))).toBe(0);
      expect(await db0.exists(keyOf(name, 60000, 'x'))).toBe(0);
    });

    it('survives a reconnect: the db-2 limiter still counts in db 2 after the socket drops', async () => {
      const name = `db2-reconnect-${hex(4)}`;
      const c = client({ db: 2, retryStrategy: () => 10 });
      const l = limiter({ client: c, name });
      await l.hit('x');
      await admin.call('CLIENT', 'KILL', 'ID', String(await c.call('CLIENT', 'ID')));
      await sleep(100);
      await l.hit('x');
      expect(await db2.zcard(keyOf(name, 60000, 'x'))).toBe(2);
      expect(await db0.exists(keyOf(name, 60000, 'x'))).toBe(0);
    });

    it('reset() on db 2 deletes the db-2 bucket and leaves a same-name db-0 key alone', async () => {
      const name = `db2-reset-${hex(4)}`;
      const key = keyOf(name, 60000, 'x');
      await db0.set(key, 'db0');
      const c = client({ db: 2 });
      const l = limiter({ client: c, name, limit: 1 });
      await l.hit('x');
      expect((await l.hit('x')).allowed).toBe(false);
      await l.reset('x');
      expect(await db2.exists(key)).toBe(0);
      expect(await db0.get(key)).toBe('db0');
      expect(await c.call('CLIENT', 'INFO')).toMatch(/ db=2 /);
      expect(await l.hit('x')).toMatchObject({ allowed: true, remaining: 0 });
    });

    it('reset() after a reconnect still targets db 2', async () => {
      const name = `db2-reset-reconnect-${hex(4)}`;
      const key = keyOf(name, 60000, 'x');
      await db0.set(key, 'db0');
      const c = client({ db: 2, retryStrategy: () => 10 });
      const l = limiter({ client: c, name });
      await l.hit('x');
      await admin.call('CLIENT', 'KILL', 'ID', String(await c.call('CLIENT', 'ID')));
      await sleep(100);
      await l.reset('x');
      expect(await db2.exists(key)).toBe(0);
      expect(await db0.get(key)).toBe('db0');
    });

    it('cancel() on db 2 removes the db-2 entry and leaves a same-name db-0 key alone', async () => {
      const name = `db2-cancel-${hex(4)}`;
      const key = keyOf(name, 60000, 'x');
      const c = client({ db: 2 });
      const l = limiter({ client: c, name, limit: 1 });
      const { token } = await l.hit('x');
      await db0.zadd(key, Date.now() * 1000, token!);
      expect(await l.cancel('x', token!)).toBe(true);
      expect(await db2.exists(key)).toBe(0);
      expect(await db0.zscore(key, token!)).not.toBeNull();
      expect(await l.hit('x')).toMatchObject({ allowed: true, remaining: 0 });
    });

    describe.each(MODES)('an index the server rejects (fail %s)', (failMode) => {
      it('load() and hit() throw, cached or after SCRIPT FLUSH, and a db-0 bucket is untouched', async () => {
        const name = `db-bad-${hex(4)}`;
        const key = keyOf(name, 60000, 'x');
        await db0.zadd(key, Date.now() * 1000 - 1_000_000_000, 'old', Date.now() * 1000, 'new');
        await db0.pexpire(key, 600_000);
        const members = await db0.zrange(key, '0', '-1', 'WITHSCORES');
        const onError = vi.fn();
        const l = limiter({ client: client({ db: 9999 }), name, failMode, onError });
        await expect(l.load()).rejects.toThrow(/ERR/);
        await limiter().load(); // cached
        await expect(l.hit('x')).rejects.toThrow(/ERR/);
        await admin.call('SCRIPT', 'FLUSH');
        await expect(l.hit('x')).rejects.toThrow(/ERR/);
        expect(onError).not.toHaveBeenCalled();
        expect(await db0.zrange(key, '0', '-1', 'WITHSCORES')).toEqual(members);
        const ttl = await db0.pttl(key);
        expect(ttl).toBeGreaterThan(590_000);
        expect(ttl).toBeLessThanOrEqual(600_000);
      });

      it('cancel() throws and a seeded db-0 bucket keeps its members and TTL', async () => {
        const name = `db-bad-cancel-${hex(4)}`;
        const key = keyOf(name, 60000, 'x');
        const token = 'b'.repeat(32);
        await db0.zadd(key, Date.now() * 1000, token);
        await db0.pexpire(key, 600_000);
        const onError = vi.fn();
        const l = limiter({ client: client({ db: 9999 }), name, failMode, onError });
        await expect(l.cancel('x', token)).rejects.toThrow(/ERR/);
        expect(onError).not.toHaveBeenCalled();
        expect(await db0.zscore(key, token)).not.toBeNull();
        expect(await db0.pttl(key)).toBeGreaterThan(590_000);
      });

      it('reset() throws and a seeded db-0 bucket keeps its members and TTL', async () => {
        const name = `db-bad-reset-${hex(4)}`;
        const key = keyOf(name, 60000, 'x');
        await db0.zadd(key, Date.now() * 1000, 'new');
        await db0.pexpire(key, 600_000);
        const members = await db0.zrange(key, '0', '-1', 'WITHSCORES');
        const onError = vi.fn();
        const l = limiter({ client: client({ db: 9999 }), name, failMode, onError });
        await expect(l.reset('x')).rejects.toThrow(/ERR/);
        expect(onError).not.toHaveBeenCalled();
        expect(await db0.zrange(key, '0', '-1', 'WITHSCORES')).toEqual(members);
        expect(await db0.pttl(key)).toBeGreaterThan(590_000);
      });
    });

    describe('a user denied SELECT', () => {
      const user = `rsw-itest-nosel-${hex(4)}`;

      beforeAll(async () => {
        await admin.call('ACL', 'SETUSER', user, 'on', '>pw', '~*', '+@all', '-select');
      });

      afterAll(async () => {
        await admin.call('ACL', 'DELUSER', user);
      });

      it.each(MODES)('hit() throws and records nothing in db 0 (fail %s)', async (failMode) => {
        const name = `db-acl-${hex(4)}`;
        const onError = vi.fn();
        const c = client({ username: user, password: 'pw', db: 2 });
        const l = limiter({ client: c, name, failMode, onError });
        await expect(l.hit('x')).rejects.toThrow(/NOPERM|permission/i);
        expect(onError).not.toHaveBeenCalled();
        expect(await db0.exists(keyOf(name, 60000, 'x'))).toBe(0);
      });

      it.each(MODES)('cancel() throws and a db-0 entry survives (fail %s)', async (failMode) => {
        const name = `db-acl-cancel-${hex(4)}`;
        const key = keyOf(name, 60000, 'x');
        const token = 'c'.repeat(32);
        await db0.zadd(key, Date.now() * 1000, token);
        const onError = vi.fn();
        const c = client({ username: user, password: 'pw', db: 2 });
        const l = limiter({ client: c, name, failMode, onError });
        await expect(l.cancel('x', token)).rejects.toThrow(/NOPERM|permission/i);
        expect(onError).not.toHaveBeenCalled();
        expect(await db0.zscore(key, token)).not.toBeNull();
      });

      it.each(MODES)('reset() throws and a db-0 bucket survives (fail %s)', async (failMode) => {
        const name = `db-acl-reset-${hex(4)}`;
        const key = keyOf(name, 60000, 'x');
        await db0.set(key, 'db0');
        const onError = vi.fn();
        const c = client({ username: user, password: 'pw', db: 2 });
        const l = limiter({ client: c, name, failMode, onError });
        await expect(l.reset('x')).rejects.toThrow(/NOPERM|permission/i);
        expect(onError).not.toHaveBeenCalled();
        expect(await db0.get(key)).toBe('db0');
      });
    });
  });
});
