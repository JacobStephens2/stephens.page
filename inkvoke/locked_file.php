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
            // A read error can look like EOF after a matching prefix. Check
            // the length independently before trusting the bytes we read.
            $length = strlen($original);
            return @rewind($stream)
                && @fread($stream, $length + 1) === $original
                && (@fstat($stream)['size'] ?? null) === $length;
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
        try {
            // A wrapper can throw again while PHP collects stream metadata.
            $path = @stream_get_meta_data($stream)['uri'] ?? 'locked file';
        } catch (Throwable) {
            $path = 'locked file';
        }
        error_log("inkvoke try: cannot $operation $path: " . $error->getMessage());
    }
}
