<?php

declare(strict_types=1);

/**
 * Live-try spend. The one public operation records the running estimated cost
 * of a successful live try to the public tally and the durable copy.
 * The contact form is not a caller.
 */
final class LiveTrySpend
{
    private const NOTE = 'Estimated live-try OpenAI image spend (gpt-image-2 rates). '
        . 'Running tally for public gallery items; hidden images are excluded '
        . '(dashboard hide subtracts their cost).';

    /**
     * @return array{total_usd: float, image_count: int, updated_at: int}
     */
    public static function record(?float $costUsd, int $now, string $publicPath, string $durablePath, string $trialsPath): array
    {
        $fp = self::openLocked($publicPath);
        if (!is_resource($fp)) {
            return self::fallbackTally($publicPath, $durablePath);
        }

        $base = self::zeros();
        try {
            $original = @stream_get_contents($fp);
            if ($original === false) {
                return self::fallbackTally($publicPath, $durablePath);
            }
            $base = self::base($original, $durablePath, $trialsPath);
            $next = self::apply($base, $costUsd, $now);
            $bytes = self::encode($next);
            if ($bytes === null || !self::writeLocked($fp, $publicPath, $bytes, $original)) {
                return $base;
            }
        } catch (Throwable $e) {
            error_log('inkvoke try: spend public tally error: ' . $e->getMessage());
            return $base;
        } finally {
            self::unlock($fp);
        }

        self::mirror($durablePath, $bytes);
        return $next;
    }

    /** @return resource|null */
    private static function openLocked(string $path)
    {
        try {
            if (!self::ensureDir($path)) {
                return null;
            }
            $existed = is_file($path);
            $fp = @fopen($path, 'c+');
            if ($fp === false) {
                return null;
            }
            if (!flock($fp, LOCK_EX)) {
                fclose($fp);
                if (!$existed && is_file($path) && @filesize($path) === 0) {
                    @unlink($path);
                }
                return null;
            }
            return $fp;
        } catch (Throwable $e) {
            error_log('inkvoke try: spend open error: ' . $e->getMessage());
            return null;
        }
    }

    /** @param resource|null $fp */
    private static function unlock($fp): void
    {
        if (!is_resource($fp)) {
            return;
        }
        @flock($fp, LOCK_UN);
        @fclose($fp);
    }

    /**
     * @return array{total_usd: float, image_count: int, updated_at: int}
     */
    private static function base(string $publicRaw, string $durablePath, string $trialsPath): array
    {
        $public = self::tallyFromBytes($publicRaw);
        if ($public !== null) {
            return $public;
        }
        $durable = self::positiveDurable($durablePath);
        if ($durable !== null) {
            return $durable;
        }
        return self::fromTrials($trialsPath);
    }

    /**
     * @return array{total_usd: float, image_count: int, updated_at: int}
     */
    private static function fromTrials(string $path): array
    {
        $fh = @fopen($path, 'rb');
        if ($fh === false) {
            return self::zeros();
        }
        $total = 0.0;
        $count = 0;
        try {
            while (($line = fgets($fh)) !== false) {
                $line = trim($line);
                if ($line === '') {
                    continue;
                }
                $event = json_decode($line, true);
                if (!is_array($event)) {
                    continue;
                }
                if (($event['event'] ?? '') !== 'try' || empty($event['ok'])) {
                    continue;
                }
                if (!isset($event['cost_usd']) || !is_numeric($event['cost_usd'])) {
                    continue;
                }
                $cost = (float) $event['cost_usd'];
                if (is_finite($cost)) {
                    $total += $cost;
                }
                $count++;
            }
        } finally {
            fclose($fh);
        }
        return [
            'total_usd' => $total,
            'image_count' => $count,
            'updated_at' => 0,
        ];
    }

    /**
     * @return array{total_usd: float, image_count: int, updated_at: int}|null
     */
    private static function tallyFromBytes(string $raw): ?array
    {
        $data = json_decode($raw, true);
        return is_array($data) ? self::tallyFromArray($data) : null;
    }

    /** @return array{total_usd: float, image_count: int, updated_at: int} */
    private static function tallyFromArray(array $data): array
    {
        return [
            'total_usd' => self::dollarsOf($data['total_usd'] ?? 0),
            'image_count' => self::wholeNumber($data['image_count'] ?? 0),
            'updated_at' => self::wholeNumber($data['updated_at'] ?? 0),
        ];
    }

    /** @return array{total_usd: float, image_count: int, updated_at: int}|null */
    private static function readTally(string $path): ?array
    {
        $raw = self::readBytes($path);
        if ($raw === null) {
            return null;
        }
        return self::tallyFromBytes($raw);
    }

    private static function readBytes(string $path): ?string
    {
        try {
            if (!@is_file($path) || !@is_readable($path)) {
                return null;
            }
            $raw = @file_get_contents($path);
            return is_string($raw) ? $raw : null;
        } catch (Throwable $e) {
            return null;
        }
    }

    /**
     * A durable JSON array whose image count or total is already positive.
     * A non-finite total is positive when it is greater than zero, and the
     * dollars copied forward are zero so the public file stays a number.
     *
     * @return array{total_usd: float, image_count: int, updated_at: int}|null
     */
    private static function positiveDurable(string $path): ?array
    {
        $raw = self::readBytes($path);
        if ($raw === null) {
            return null;
        }
        $data = json_decode($raw, true);
        if (!is_array($data)) {
            return null;
        }
        $tally = self::tallyFromArray($data);
        $amount = $data['total_usd'] ?? null;
        $positive = is_numeric($amount) && (float) $amount > 0;
        if ($tally['image_count'] <= 0 && !$positive) {
            return null;
        }
        return $tally;
    }

    private static function dollarsOf(mixed $value): float
    {
        $number = is_numeric($value) ? (float) $value : 0.0;
        return is_finite($number) ? $number : 0.0;
    }

    private static function wholeNumber(mixed $value): int
    {
        if (is_int($value)) {
            return $value;
        }
        if ((is_float($value) && is_finite($value)) || (is_string($value) && is_numeric($value))) {
            return (int) $value;
        }
        return 0;
    }

    private static function added(?float $cost): float
    {
        if ($cost === null || !is_finite($cost) || $cost <= 0) {
            return 0.0;
        }
        return $cost;
    }

    /**
     * @param array{total_usd: float, image_count: int, updated_at: int} $base
     * @return array{total_usd: float, image_count: int, updated_at: int}
     */
    private static function apply(array $base, ?float $cost, int $now): array
    {
        return [
            'total_usd' => round(max(0.0, $base['total_usd'] + self::added($cost)), 6),
            'image_count' => $base['image_count'] + 1,
            'updated_at' => $now,
        ];
    }

    /** @param array{total_usd: float, image_count: int, updated_at: int} $tally */
    private static function encode(array $tally): ?string
    {
        $json = json_encode([
            'total_usd' => $tally['total_usd'],
            'image_count' => $tally['image_count'],
            'updated_at' => $tally['updated_at'],
            'currency' => 'USD',
            'note' => self::NOTE,
        ], JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
        if ($json === false) {
            return null;
        }
        return $json . "\n";
    }

    /** @return array{total_usd: float, image_count: int, updated_at: int} */
    private static function zeros(): array
    {
        return [
            'total_usd' => 0.0,
            'image_count' => 0,
            'updated_at' => 0,
        ];
    }

    /** @param resource $fp */
    private static function replace($fp, string $path, string $bytes): bool
    {
        try {
            $length = strlen($bytes);
            // Keep the original tail until the new bytes have been written and flushed.
            return @rewind($fp)
                && @fwrite($fp, $bytes) === $length
                && @fflush($fp)
                && @ftruncate($fp, $length);
        } catch (Throwable $e) {
            error_log('inkvoke try: spend write error at ' . $path . ': ' . $e->getMessage());
            return false;
        }
    }

    /** @param resource $fp */
    private static function writeLocked($fp, string $path, string $bytes, string $original): bool
    {
        if (!self::replace($fp, $path, $bytes)) {
            self::replace($fp, $path, $original);
            return false;
        }
        try {
            @chmod($path, 0664);
        } catch (Throwable $e) {
            error_log('inkvoke try: spend chmod error at ' . $path . ': ' . $e->getMessage());
        }
        return true;
    }

    private static function mirror(string $path, string $bytes): void
    {
        $fp = self::openLocked($path);
        if (!is_resource($fp)) {
            return;
        }
        try {
            $original = @stream_get_contents($fp);
            if ($original !== false) {
                self::writeLocked($fp, $path, $bytes, $original);
            }
        } catch (Throwable $e) {
            error_log('inkvoke try: spend durable mirror error: ' . $e->getMessage());
        } finally {
            self::unlock($fp);
        }
    }

    /**
     * Durable array when the public file has no tally, otherwise zeros.
     *
     * @return array{total_usd: float, image_count: int, updated_at: int}
     */
    private static function fallbackTally(string $publicPath, string $durablePath): array
    {
        if (self::readTally($publicPath) !== null) {
            return self::zeros();
        }
        $durable = self::readTally($durablePath);
        if ($durable !== null) {
            return $durable;
        }
        return self::zeros();
    }

    private static function ensureDir(string $path): bool
    {
        $dir = dirname($path);
        if (is_dir($dir)) {
            return true;
        }
        return @mkdir($dir, 0775, true) || is_dir($dir);
    }
}
