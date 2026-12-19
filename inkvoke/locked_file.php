<?php

declare(strict_types=1);

/**
 * Rewrite a stream already locked by the caller, keeping the old tail until
 * the replacement has been written and flushed in full.
 *
 * @param resource $stream
 */
function replace_locked_file_contents($stream, string $bytes): bool
{
    $length = strlen($bytes);
    return @rewind($stream)
        && @fwrite($stream, $bytes) === $length
        && @fflush($stream)
        && @ftruncate($stream, $length);
}
