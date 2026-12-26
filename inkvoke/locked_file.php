<?php

declare(strict_types=1);

enum LockedFileReplacement
{
    case Complete;
    case OriginalIntact;
    case RecoveryUncertain;

    /**
     * The caller supplies the bytes read under its exclusive lock and keeps
     * ownership of the stream and lock through replacement and recovery.
     *
     * @param resource $stream
     */
    public static function attempt($stream, string $original, string $replacement): self
    {
        if (self::write($stream, $replacement, 'replace')) {
            return self::Complete;
        }
        if (self::matchesOriginal($stream, $original) || self::write($stream, $original, 'restore')) {
            return self::OriginalIntact;
        }
        return self::RecoveryUncertain;
    }

    /** @param resource $stream */
    private static function matchesOriginal($stream, string $original): bool
    {
        try {
            return @rewind($stream) && @stream_get_contents($stream) === $original && @feof($stream);
        } catch (Throwable $error) {
            self::logError($stream, 'verify', $error);
            return false;
        }
    }

    /** @param resource $stream */
    private static function write($stream, string $bytes, string $operation): bool
    {
        try {
            // Keep the old tail until the full write has been flushed.
            $length = strlen($bytes);
            return @rewind($stream)
                && @fwrite($stream, $bytes) === $length
                && @fflush($stream)
                && @ftruncate($stream, $length);
        } catch (Throwable $error) {
            self::logError($stream, $operation, $error);
            return false;
        }
    }

    /** @param resource $stream */
    private static function logError($stream, string $operation, Throwable $error): void
    {
        $path = stream_get_meta_data($stream)['uri'];
        error_log("inkvoke try: cannot $operation $path: " . $error->getMessage());
    }
}
