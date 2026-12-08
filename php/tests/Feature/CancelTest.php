<?php

declare(strict_types=1);

namespace GeorgiMorozov\RedisSlidingWindow\Tests\Feature;

use GeorgiMorozov\RedisSlidingWindow\FailMode;
use GeorgiMorozov\RedisSlidingWindow\SlidingWindowLimiter;
use GeorgiMorozov\RedisSlidingWindow\Tests\Support\Server;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Test;
use PHPUnit\Framework\TestCase;

/**
 * Feature level: cancel() through the public API on a real server, with Predis and with phpredis
 * (docs/design.md "Cancelling a hit"). The integration suite covers scope, TTL, stale tokens and outages.
 */
final class CancelTest extends TestCase
{
    /** @return iterable<string, array{'predis'|'phpredis'}> */
    public static function kinds(): iterable
    {
        yield 'predis' => ['predis'];
        yield 'phpredis' => ['phpredis'];
    }

    #[Test]
    #[DataProvider('kinds')]
    public function cancelling_an_admission_frees_its_slot_and_the_token_works_once(string $kind): void
    {
        $limiter = new SlidingWindowLimiter(Server::client($kind), 'feat-cancel-' . Server::hex(4), 1, 60_000, FailMode::Closed);
        $admitted = $limiter->hit('x');
        self::assertMatchesRegularExpression('/^[0-9a-f]{32}$/D', (string) $admitted->token);
        $denied = $limiter->hit('x');
        self::assertFalse($denied->allowed);
        self::assertNull($denied->token);
        self::assertTrue($limiter->cancel('x', (string) $admitted->token));
        self::assertFalse($limiter->cancel('x', (string) $admitted->token));
        $next = $limiter->hit('x');
        self::assertTrue($next->allowed);
        self::assertSame(0, $next->remaining);
    }
}
