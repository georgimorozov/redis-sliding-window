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
 * Feature level: reset() through the public API on a real server, with Predis and with phpredis
 * (docs/design.md "Resetting a bucket"). The integration suite covers scope and outages.
 */
final class ResetTest extends TestCase
{
    /** @return iterable<string, array{'predis'|'phpredis'}> */
    public static function kinds(): iterable
    {
        yield 'predis' => ['predis'];
        yield 'phpredis' => ['phpredis'];
    }

    #[Test]
    #[DataProvider('kinds')]
    public function a_full_bucket_is_deleted_and_the_next_hit_is_allowed(string $kind): void
    {
        $client = Server::client($kind);
        $name = 'feat-reset-' . Server::hex(4);
        $limiter = new SlidingWindowLimiter($client, $name, 3, 60_000, FailMode::Closed);
        for ($i = 0; $i < 3; $i++) {
            $limiter->hit('x');
        }
        self::assertFalse($limiter->hit('x')->allowed);
        $limiter->reset('x');
        self::assertSame(0, (int) $client->exists("rsw:{$name}:60000:x"));
        $result = $limiter->hit('x');
        self::assertTrue($result->allowed);
        self::assertSame(2, $result->remaining);
        self::assertFalse($result->degraded);
    }
}
