<?php

declare(strict_types=1);

namespace GeorgiMorozov\RedisSlidingWindow\Tests\Feature;

use GeorgiMorozov\RedisSlidingWindow\ErrorContext;
use GeorgiMorozov\RedisSlidingWindow\FailMode;
use GeorgiMorozov\RedisSlidingWindow\SlidingWindowLimiter;
use GeorgiMorozov\RedisSlidingWindow\UnavailableReport;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\Attributes\Test;
use PHPUnit\Framework\TestCase;
use Predis\Client;

/**
 * Feature level: an outage through the public API, with Predis and with phpredis (docs/design.md "The callback"):
 * onError gets the report, the context and, as its third argument, the client's own Throwable.
 */
final class OutageTest extends TestCase
{
    /** @return iterable<string, array{string, FailMode}> */
    public static function kindsAndModes(): iterable
    {
        foreach (['predis', 'phpredis'] as $kind) {
            foreach (FailMode::cases() as $mode) {
                yield "{$kind} fail {$mode->value}" => [$kind, $mode];
            }
        }
    }

    #[Test]
    #[DataProvider('kindsAndModes')]
    public function a_refused_port_reports_the_clients_error_as_the_third_argument(string $kind, FailMode $mode): void
    {
        // Port 1 refuses connections.
        if ($kind === 'predis') {
            $client = new Client(['host' => '127.0.0.1', 'port' => 1, 'timeout' => 1.0, 'read_write_timeout' => 1.0]);
        } else {
            $client = new \Redis();
            try {
                $client->connect('127.0.0.1', 1, 1.0);
            } catch (\RedisException) {
                // The limiter's first call sees the outage itself.
            }
        }
        $calls = [];
        $limiter = new SlidingWindowLimiter($client, 'feat-outage', 5, 1000, $mode, static function (UnavailableReport $report, ErrorContext $context, \Throwable $error) use (&$calls): void {
            $calls[] = [$report, $context, $error];
        });
        $result = $limiter->hit('user-42');

        self::assertTrue($result->degraded);
        self::assertSame($mode === FailMode::Open, $result->allowed);
        self::assertCount(1, $calls);
        self::assertSame(['reason' => 'connection', 'message' => 'Redis or Valkey unavailable: connection'], get_object_vars($calls[0][0]));
        self::assertSame(['name' => 'feat-outage', 'failMode' => $mode], get_object_vars($calls[0][1]));
        self::assertInstanceOf($kind === 'predis' ? \Predis\PredisException::class : \RedisException::class, $calls[0][2]);
    }
}
