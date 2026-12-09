# redis-sliding-window

A small, hardened sliding-window rate limiter for Redis and Valkey: one atomic Lua script, with TypeScript and
PHP packages that share it.

- An exact sliding window (a sliding log), decided on the server's clock in one round trip.
- Safe under concurrent bursts: N simultaneous requests on an empty bucket with limit L allow exactly min(N, L).
- Results carry `allowed`, `remaining` and the retry time, ready for a `429` with `Retry-After`.
- An explicit fail-open or fail-closed choice when the server cannot answer, reported through your callback.
- TypeScript (ioredis) and PHP (Predis, phpredis, plus a Laravel middleware), tested against the same vectors.

Status: v1.3.0 is the latest stable release; install it by pinning the `v1.3.0` tag (changes in `CHANGELOG.md`,
release process in `docs/release.md`). The contract (bucket keys, the
script's interface, both APIs, the failure policy and the test plan) is `docs/design.md`.

## Why a sliding window

A fixed-window counter (`INCR` plus `EXPIRE` per minute) resets at each boundary, so a client can send the full
limit at the end of one window and the full limit again at the start of the next: twice the limit in a moment.
A sliding window counts the requests of the last `windowMs` milliseconds at every call, so no span of `windowMs`
ever holds more than the limit. This library keeps one sorted-set entry per allowed request, which makes the
window exact (no estimate from weighted neighbouring counters) and lets a denied result say exactly when the next
request can succeed.

## Install

Releases are git tags; pin one. Nothing is published to the npm or Packagist registries; installs come from git tags only.

TypeScript (Node.js 22+, ESM, ioredis):

```bash
npm install ioredis "github:georgimorozov/redis-sliding-window#vX.Y.Z"
```

PHP (8.3+, 64-bit, Predis 3.7+ or phpredis 6.3+), with a VCS repository in `composer.json`:

```json
{
  "repositories": [{ "type": "vcs", "url": "https://github.com/georgimorozov/redis-sliding-window" }],
  "require": { "georgimorozov/redis-sliding-window": "X.Y.Z" }
}
```

## Usage: TypeScript

```ts
import { Redis } from 'ioredis';
import { SlidingWindowLimiter, retryAfterSeconds } from 'redis-sliding-window';

// One long-lived client for the whole process (any database, no keyPrefix).
const redis = new Redis({ host: '127.0.0.1', port: 6379, commandTimeout: 1000 });

export const loginLimiter = new SlidingWindowLimiter({
  client: redis,
  name: 'login',
  limit: 5,
  windowMs: 15 * 60_000,
  failMode: 'closed',
  onError: (report, context) => {
    // Use your structured logger or error tracker (Sentry, pino, ...), not console output.
    appLogger.warn(
      { limiter: context.name, failMode: context.failMode, reason: report.reason },
      report.message,
    );
  },
});
await loginLimiter.load(); // optional: SCRIPT LOAD at startup; throws if the server rejects it

const result = await loginLimiter.hit(clientIp);
if (!result.allowed) {
  // respond 429 with Retry-After: retryAfterSeconds(result)
}
```

`hit()` returns `{ allowed, remaining, retryAfterMs, resetAfterMs, resetAt, degraded }`, plus `token` when allowed
and not degraded (see "Cancelling a hit"). `retryAfterSeconds()`
rounds `retryAfterMs` up to whole seconds (at least 1 when denied, 0 when allowed).

`await loginLimiter.reset(clientIp)` deletes that identifier's bucket (for example after a successful sign-in),
so its next `hit()` starts a fresh window. It validates the identifier like `hit()` and resolves to nothing. It
throws on every error, outages included, in both failure modes, and never calls `onError`: see "Resetting a
bucket" below.

### Express

```ts
import type { NextFunction, Request, Response } from 'express';

app.post(
  '/login',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await loginLimiter.hit(req.ip ?? 'unknown');
      if (!result.allowed) {
        res.set('Retry-After', String(retryAfterSeconds(result)));
        res.status(429).send('Too Many Requests');
        return;
      }
      next();
    } catch (error) {
      next(error);
    }
  },
  loginHandler,
);
```

Behind a proxy, set Express's `trust proxy` to the actual proxy addresses or hop count of your deployment (never
a blanket `true`), and make sure the last trusted proxy overwrites `X-Forwarded-For`. Otherwise a client can
rotate that header and get a fresh bucket per request.

### Hono

```ts
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';

const rateLimit = (limiter: SlidingWindowLimiter, key: (c: Context) => string) =>
  createMiddleware(async (c, next) => {
    const result = await limiter.hit(key(c));
    if (!result.allowed) {
      c.header('Retry-After', String(retryAfterSeconds(result)));
      return c.text('Too Many Requests', 429);
    }
    await next();
  });

app.post('/login', rateLimit(loginLimiter, (c) => clientAddress(c)), loginHandler);
```

`clientAddress` stands for whatever your runtime or proxy guarantees (for example Hono's `getConnInfo` helper for
your adapter). A client can set `X-Forwarded-For` itself unless a trusted proxy overwrites it.

### Astro (server output, Node adapter)

This example needs an adapter that provides a trusted `context.clientAddress` (such as `@astrojs/node`); Astro
throws when the adapter provides none. On other adapters, use that platform's trusted client-address source.

```ts
// src/middleware.ts
import { defineMiddleware } from 'astro:middleware';

export const onRequest = defineMiddleware(async (context, next) => {
  if (context.url.pathname === '/api/login' && context.request.method === 'POST') {
    const result = await loginLimiter.hit(context.clientAddress);
    if (!result.allowed) {
      return new Response('Too Many Requests', {
        status: 429,
        headers: { 'Retry-After': String(retryAfterSeconds(result)) },
      });
    }
  }
  return next();
});
```

On long-lived Node servers, create the client and the limiters once, in a module the middleware imports, never
per request. This library needs a TCP Redis client such as ioredis, so serverless runtimes without one (for
example Cloudflare Workers, which also forbids reusing a client across requests) are not supported.

## Usage: PHP and Laravel

```php
use GeorgiMorozov\RedisSlidingWindow\FailMode;
use GeorgiMorozov\RedisSlidingWindow\SlidingWindowLimiter;

$redis = new Predis\Client([
    'host' => '127.0.0.1',
    'persistent' => true,
    'timeout' => 1.0,
    'read_write_timeout' => 1.0,
]);
$limiter = new SlidingWindowLimiter($redis, 'login', 5, 900_000, FailMode::Closed);

$result = $limiter->hit($_SERVER['REMOTE_ADDR']);
if (!$result->allowed) {
    http_response_code(429);
    header('Retry-After: ' . $result->retryAfterSeconds());
    exit;
}
```

After a successful sign-in, and only then, clear that client's bucket:

```php
if ($signedIn) {
    $limiter->reset($_SERVER['REMOTE_ADDR']); // deletes that bucket; throws on every error, outages included
}
```

In Laravel the service provider is auto-discovered. Define limiters in `config/redis-sliding-window.php`, then:

```php
Route::post('/login', LoginController::class)->middleware('sliding-window:login');
```

The middleware keys requests by the signed-in user's id, else the client IP, and answers a denied request with a
429 and `Retry-After`. During an outage it logs at most one warning a minute per limiter, through Laravel's
logger, using a marker in the cache store named by `warning_store` (default `file`; never Redis; `null` logs
every degraded result). Configuration, the connection (it needs an empty key prefix), phpredis and the `onError`
callback: `docs/php.md`.

## Failure policy

Every limiter is constructed with a required `failMode`; there is no default.

- **Outages degrade.** No reply from the server (connect failure, timeout, closed connection) or a transient
  server state (`LOADING`, `BUSY`, `MASTERDOWN`, `READONLY`) returns a result with `degraded: true`: allowed
  under `open`, denied under `closed` (retry after `windowMs`). `onError(report, context, error)` runs once for
  each degraded result, with the reason and the limiter's name, never the identifier; whatever the callback throws
  never changes the result, and `hit()` does not throw on an outage. The optional third argument, `error`, is the
  original client error with its stack, for an error tracker (`Sentry.captureException(error)`). Unlike `report`,
  it can contain the command and its arguments (the key, so the identifier), the host and the port, so send it
  deliberately. Laravel's built-in degraded-result warning never logs it; pass your own `onError` to the limiter
  class to report it.
- **Misconfiguration throws.** A server reply that rejects the credentials or the configuration (`NOAUTH`,
  `WRONGPASS`, `NOPERM`, `OOM`, `ERR` and others) throws in both modes, so a broken deploy is loud.

Fairness quotas (API limits, per-user burst caps) usually fail open: a limiter outage should not become a product
outage, and the worst case is some unthrottled traffic while it lasts. Fail closed where a flood is harmful and
the caller is unauthenticated: sign-in links, password resets, SMS, contact forms, sign-up, guessable secrets. A
timeout does not tell whether the script ran, so a degraded request may still count. Details: `docs/design.md`,
"Failure policy".

### Resetting a bucket

`reset(identifier)` (PHP `reset(string $identifier): void`) sends `DEL` for exactly the bucket `hit()` uses: this
limiter's prefix, name and window plus the identifier. The limit is not part of the key, so limiters that differ
only in their limit share the bucket; other identifiers, windows and names are untouched. An absent key is not an
error.

- **Every error throws, in both modes.** An outage, a timeout or a server error rejects (TypeScript) or throws
  (PHP) with the client's error; `onError` and Laravel's degraded-result warning never run, so handle and log the
  failure yourself. A deletion that silently "succeeded" during an outage would leave history the caller thinks
  is gone. If resetting is not essential to the request (say, after a successful sign-in), catch the error rather
  than failing the request over a cache blip.
- **Success means** the server acknowledged deleting the key, or that it was absent, when the command ran. A hit
  arriving right after can recreate it. Replicas, persistence files and backups follow the server's own rules.
- **A timeout leaves the outcome unknown**: the server may still have deleted the bucket. The library never
  retries, but a client resend (ioredis `autoResendUnfulfilledCommands`) or an application retry deletes again,
  which also erases any hits recorded in between.
- Permissions: `DEL` on the key; an ioredis limiter on a `db` other than 0 sends `EVAL` with a script that runs
  `SELECT` then `DEL`, so it needs `EVAL` and `SELECT` too. A rejected `SELECT` deletes nothing.

It resets the limiter's current history; it is not an erasure of the identifier from other limiters, old windows
or backups.

### Cancelling a hit

An allowed, non-degraded result carries `token` (PHP `?string $token`, null otherwise): the entry that hit recorded.
`cancel(identifier, token)` (TypeScript `Promise<boolean>`, PHP `cancel(string $identifier, string $token): bool`)
sends `ZREM` for exactly that entry in the same bucket `hit()` uses, after the same identifier validation; a token
that is not 32 lowercase hex characters throws `TypeError`/`InvalidArgumentException` without sending anything. Use
it to give a slot back when the work the hit guarded did not happen (for example the request failed upstream).

```ts
const result = await limiter.hit(userId);
if (result.allowed && result.token) {
  try {
    await doWork();
  } catch (error) {
    await limiter.cancel(userId, result.token).catch(reportCancelFailure); // never fail the request over this
    throw error;
  }
}
```

- **`true` means this call physically removed the entry; `false` means it was not there** (already cancelled, aged
  out and pruned, reset, or the key expired). `true` does not promise capacity came back: an entry already older
  than the window still counts as removed until a later hit prunes it, and a bucket holding more entries than the
  limit (after a lowered limit) can stay full after one cancellation.
- **Tokens are random and single-use.** A stale token from before a `reset()` or an expiry never matches a newer
  admission, so it removes nothing and returns `false`. Denied and degraded results carry no token; a degraded
  hit may still have recorded an entry that cannot be cancelled.
- **Every error throws, in both modes**, like `reset()`, and `onError` never runs. Catch it yourself: a cancel used
  as request cleanup must not turn a request that succeeded into an error during a cache blip.
- **A timeout or lost reply is ambiguous**: the server may have removed the entry. A retry then returns `false`,
  so `false` after a failed attempt does not tell whether the earlier attempt succeeded.
- Removing an entry never changes the key's expiry: the key may live until its old expiry even after its newest
  entry is cancelled. Removing the last entry deletes the key.
- Permissions: `ZREM` on the key; an ioredis limiter on a `db` other than 0 sends `EVAL` with a script that runs
  `SELECT` then `ZREM`, so it needs `EVAL` and `SELECT` too. A rejected `SELECT` removes nothing.

## Connections

The library never opens connections; you pass a client. Use one long-lived client per process (ioredis), or
persistent connections per worker (PHP-FPM: Predis `persistent`, phpredis `pconnect()`), with short connect and
command timeouts so an outage degrades quickly instead of holding requests. A fresh connection per request,
especially a fresh TLS connection, is a known failure mode: every request pays the handshake, and under load the
handshakes exhaust the server's or a proxy's connection capacity.

## Performance

No benchmark numbers are published: latency depends on the network and the server far more than on this code.
What each call costs:

- **One round trip.** `hit()` sends `EVALSHA`, plus one `EVAL` when the server has not cached the script yet.
- **Server work:** `TIME`, `ZREMRANGEBYSCORE`, `ZCARD` and `ZSCORE`, then `ZADD` and `PEXPIREAT` when allowed or
  a `ZRANGE` by rank when denied: O(log N) each, plus the expired entries removed, where N is the entries in the
  bucket (at most the limit, unless a limit was lowered).
- **Memory:** one sorted set per identifier, holding one 32-character member per request allowed in the last
  window, so up to `limit` entries per key. A key expires on its own once its newest entry ages out.

Very large limits per identifier (tens of thousands per window) mean large sorted sets; a fixed or approximate
window suits those better.

## Limits

- One node: a standalone server or a primary, Redis 7.2+ or Valkey 7.2+. No Cluster clients in v1.
- ioredis: no `keyPrefix`; any `db` (v1.1.0+). For a `db` other than 0 the script selects that database itself on
  every call, so a failed connection `SELECT` never counts in database 0; an index the server rejects throws from
  `load()`, `hit()`, `reset()` and `cancel()`. Predis and phpredis: no client-level key prefix.
- One hit per call (no weighted hits) and no read-only check.
- Durability is the server's own: a restart without persistence forgets the windows.

## Architecture

```mermaid
flowchart LR
  app_ts["Node.js app"] --> ts["TypeScript package (src/)"]
  app_php["PHP app"] --> php["PHP package (php/src/)"]
  ts -->|"ioredis hit: SCRIPT LOAD at startup (db not 0: EVAL a SELECT probe), EVALSHA, EVAL on NOSCRIPT, db not 0 passed as ARGV[4]; reset: DEL (db 0) or EVAL SELECT then DEL (db not 0); cancel: ZREM (db 0) or EVAL SELECT then ZREM (db not 0)"| server[("Redis or Valkey")]
  app_laravel["Laravel app"] -->|"sliding-window:name middleware"| laravel["Laravel integration (php/src/Laravel/)"]
  laravel -->|"Limiters registry, config/redis-sliding-window.php"| php
  laravel -->|"degraded result: add() a marker, 1 per minute per limiter"| warn_store[("Laravel cache store (warning_store, default file)")]
  laravel -->|"degraded warning"| logger["Laravel logger"]
  php -->|"Predis or phpredis hit: SCRIPT LOAD at startup, EVALSHA, EVAL on NOSCRIPT; reset: DEL; cancel: ZREM"| server
  lua["lua/sliding-window.lua"] -.->|"same script text"| ts
  lua -.->|"same script text"| php
  vectors["tests/vectors/"] -.->|"same conformance cases"| ts
  vectors -.-> php
```

Each `hit()` runs the script once: when given a database index (ioredis `db` other than 0) it first selects that
database inside the script, failing before any bucket access if the server rejects it; then it reads the server's clock, drops entries older than the window, and either
records the request or reports when to retry. `reset()` does not run the script: it sends `DEL` for the bucket's
key, or, with ioredis on a database other than 0, a small `EVAL` that selects that database and then deletes the key. `cancel()` works the same way with `ZREM` of
one entry.

License: MIT.
