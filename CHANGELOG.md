# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.3.0] - 2026-12-09

### Added

- `onError` receives the original client error as an optional third argument (TypeScript `error: unknown`, PHP `\Throwable`), unwrapped, so an error tracker captures the Redis client failure's own stack: the `EVALSHA` error, or the `EVAL` fallback's after `NOSCRIPT`. The report and context are unchanged and still never hold the identifier; the error itself can (README, "Failure policy"). Two-parameter callbacks keep working (#21).

## [1.2.0] - 2026-12-08

### Added

- `cancel(identifier, token)` in both packages (TypeScript `Promise<boolean>`, PHP `bool`): an allowed, non-degraded `hit()` result now carries `token` (TypeScript `token?: string`, PHP `Result::$token`, a trailing nullable constructor parameter), and `cancel()` removes exactly that entry with `ZREM` (TypeScript on a nonzero ioredis `db`: an `EVAL` that runs `SELECT` then `ZREM`). `true` means this call removed the entry. Every error throws in both failure modes and `onError` never runs; a stale token after a reset or expiry removes nothing (README, "Cancelling a hit").

## [1.1.0] - 2026-12-07

### Added

- TypeScript: ioredis clients on a database other than 0 (`new Redis({ db: 2 })`). The limiter sends the index with every call and the script selects it itself, so a failed connection `SELECT` never reads or records against database 0; an index the server rejects, or a `SELECT` the ACL denies, throws from `load()` and `hit()` in both modes. The Lua script takes an optional fourth argument, so its SHA changes; with `db` unset or 0 the calls are as before.

- `reset(identifier)` in both packages (TypeScript `Promise<void>`, PHP `void`): deletes exactly the bucket `hit()` uses, after the same identifier validation, with `DEL` (TypeScript on a nonzero ioredis `db`: an `EVAL` that runs `SELECT` then `DEL`). Every error throws in both failure modes and `onError` never runs; a timeout leaves the outcome unknown (README, "Resetting a bucket").

### Changed

- Laravel: during an outage the degraded-result warning is logged at most once a minute per limiter, using a marker in a local Laravel cache store (`warning_store`, env `RSW_WARNING_STORE`, default `file`; `null` logs every result). A failing store logs anyway and never fails the request.

## [1.0.0] - 2026-11-04

### Added

- README: why a sliding window, install by git tag for both languages, Express, Hono, Astro and Laravel examples, the failure policy, connection advice, per-call cost and limits.
- The PHP package: `SlidingWindowLimiter` for Predis 3 and phpredis 6.3+ (the same script, `SCRIPT LOAD`/`EVALSHA` with the `EVAL` fallback, and the same validation, failure policy and `onError` callback as the TypeScript package), `Result` with `retryAfterSeconds()`, `UnavailableReport` and `ErrorContext`.
- The Laravel integration: an auto-discovered service provider, a `Limiters` registry configured in `config/redis-sliding-window.php`, and the `sliding-window:<name>` route middleware (429 with `Retry-After`). Usage: `docs/php.md`.
- PHP tests: unit tests (both clients, the Laravel integration through Orchestra Testbench), the shared vectors and integration tests (including a 40-way concurrent burst from separate processes and phpredis reconnect failures) against Valkey 9.1, Valkey 7.2 and Redis 7.2, and Composer consumer smoke scenarios.
- Design contract (`docs/design.md`): bucket keys, the Lua script's interface, the TypeScript and PHP APIs, the failure policy with its error callback, and the test plan.
- The sliding-window Lua script (`lua/sliding-window.lua`): one atomic call on the server's clock, with nonce-based replay protection and a retry time that holds when a lowered limit leaves a bucket overfull.
- The TypeScript package: `SlidingWindowLimiter` for ioredis (`load()` with `SCRIPT LOAD`, `hit()` with `EVALSHA` and an `EVAL` fallback on `NOSCRIPT`), input and reply validation, the fail-open or fail-closed policy with the `onError` callback, and `retryAfterSeconds()` for a 429's `Retry-After`.
- Tests: unit tests, the shared vectors and integration tests (including a 40-way concurrent burst) against Valkey 9.1, Valkey 7.2 and Redis 7.2, and consumer smoke scenarios run from the packed tarball (`docs/smoke-tests.md`).
- Release helpers: `scripts/docker-test.sh release-dist` builds `dist/` for a release commit and `tag-check` proves a local tag installs with npm and Composer (`docs/release.md`).
- Project scaffold: the TypeScript `FailMode` and `LimitResult` types, the PHP `FailMode` enum, two shared test vectors, Docker-based checks (unit tests, integration tests against Valkey, package checks), and the release procedure (`docs/release.md`).

[Unreleased]: https://github.com/georgimorozov/redis-sliding-window/compare/v1.3.0...HEAD
[1.3.0]: https://github.com/georgimorozov/redis-sliding-window/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/georgimorozov/redis-sliding-window/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/georgimorozov/redis-sliding-window/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/georgimorozov/redis-sliding-window/releases/tag/v1.0.0
