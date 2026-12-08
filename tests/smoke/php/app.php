<?php

declare(strict_types=1);

// The consumer's HTTP front controller for scenario-http-429.php (php -S): limit 2 per minute per client IP;
// /signed-in resets the client's bucket; /failing is admitted, its work fails, and it cancels its hit.

use GeorgiMorozov\RedisSlidingWindow\FailMode;
use GeorgiMorozov\RedisSlidingWindow\SlidingWindowLimiter;

require __DIR__ . '/vendor/autoload.php';
require __DIR__ . '/clients.php';

$limiter = new SlidingWindowLimiter(
    smokeClient((string) getenv('RSW_SMOKE_CLIENT')),
    (string) getenv('RSW_SMOKE_NAME'),
    2,
    60_000,
    FailMode::Closed,
    prefix: 'rsw-smoke:',
);
if (($_SERVER['REQUEST_URI'] ?? '') === '/signed-in') {
    // As after a successful sign-in: clear this client's bucket.
    $limiter->reset((string) ($_SERVER['REMOTE_ADDR'] ?? 'unknown'));
    http_response_code(204);

    return;
}
$identifier = (string) ($_SERVER['REMOTE_ADDR'] ?? 'unknown');
$result = $limiter->hit($identifier);
if (($_SERVER['REQUEST_URI'] ?? '') === '/failing' && $result->allowed && $result->token !== null) {
    // The guarded work failed: give the slot back, never failing the request over the cancel itself.
    try {
        $removed = $limiter->cancel($identifier, $result->token);
    } catch (\Throwable) {
        $removed = false;
    }
    http_response_code(503);
    header('X-Cancelled: ' . ($removed ? 'true' : 'false'));

    return;
}
if (!$result->allowed) {
    http_response_code(429);
    header('Retry-After: ' . $result->retryAfterSeconds());
    echo 'Too Many Requests';

    return;
}
header('RateLimit-Remaining: ' . $result->remaining);
echo 'ok';
