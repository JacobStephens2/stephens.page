<?php

declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}

require dirname(__DIR__) . '/inkvoke/locked_file.php';

function check(bool $condition, string $message): void
{
    if (!$condition) {
        throw new RuntimeException($message);
    }
}

function check_locked_bytes($stream, $other, string $bytes, string $label): void
{
    check(is_resource($stream), "$label: caller keeps stream");
    check(!flock($other, LOCK_EX | LOCK_NB, $blocked) && $blocked === 1, "$label: caller keeps lock");
    check(stream_get_contents($other, offset: 0) === $bytes, "$label: exact bytes");
    check(flock($stream, LOCK_UN) && flock($other, LOCK_EX | LOCK_NB), "$label: caller releases lock");
}

function check_replacement(string $original, string $replacement): void
{
    $stream = tmpfile();
    $path = stream_get_meta_data($stream)['uri'];
    try {
        check(flock($stream, LOCK_EX), 'lock temporary file');
        fwrite($stream, $original);
        fflush($stream);

        $result = LockedFileReplacement::attempt($stream, $original, $replacement);

        check($result === LockedFileReplacement::Complete, 'replacement complete');
        $other = fopen($path, 'rb');
        check(fstat($other)['ino'] === fstat($stream)['ino'], 'same inode');
        check_locked_bytes($stream, $other, $replacement, 'replacement');
        fclose($other);
    } finally {
        fclose($stream);
    }
}

/** Inject faults while the underlying file still provides real bytes and locking. */
final class FaultyFile
{
    public $context;
    private $file;

    /**
     * PHP retries a short wrapper write. Zero stops that attempt after a
     * prefix, and an exhausted script allows the full write.
     * @var list<int|'throw'>
     */
    public array $writes = [];
    /** @var int|null Bytes readable before an injected error, or null for a normal read. */
    public ?int $failRead = null;
    public bool $throwOnEof = false;
    private bool $readFailed = false;

    public function stream_open($path, $mode, $options, &$openedPath): bool
    {
        $this->file = fopen(substr($path, strlen('fault://')), $mode);
        return is_resource($this->file);
    }

    public function stream_lock($operation): bool
    {
        return flock($this->file, $operation);
    }

    public function stream_seek($offset, $whence): bool
    {
        return fseek($this->file, $offset, $whence) === 0;
    }

    public function stream_tell(): int
    {
        return ftell($this->file);
    }

    public function stream_stat(): array
    {
        return fstat($this->file);
    }

    public function stream_read($count): string|false
    {
        if ($this->failRead !== null) {
            $this->readFailed = true;
            return $this->failRead === 0 ? false : fread($this->file, $this->failRead);
        }
        return fread($this->file, $count);
    }

    public function stream_eof(): bool
    {
        if ($this->throwOnEof) {
            throw new RuntimeException('EOF unavailable');
        }
        // A file read error can set EOF even when bytes remain.
        if ($this->readFailed) {
            return true;
        }
        return feof($this->file);
    }

    public function stream_write($bytes): int
    {
        $limit = array_shift($this->writes);
        if ($limit === 'throw') {
            throw new RuntimeException('injected write error');
        }
        return fwrite($this->file, substr($bytes, 0, $limit));
    }

    public function stream_flush(): bool
    {
        return fflush($this->file);
    }

    public function stream_truncate($size): bool
    {
        return ftruncate($this->file, $size);
    }
}

function check_failure(
    string $label,
    array $writes,
    LockedFileReplacement $expected,
    string $expectedBytes,
    ?int $failRead = null,
    string $initial = 'original',
    bool $throwOnEof = false
): void {
    $other = tmpfile();
    $stream = fopen('fault://' . stream_get_meta_data($other)['uri'], 'r+b');
    try {
        check(flock($stream, LOCK_EX), "$label: lock file");
        fwrite($stream, $initial);
        fflush($stream);
        rewind($stream);
        $original = stream_get_contents($stream);
        $adapter = stream_get_meta_data($stream)['wrapper_data'];
        $adapter->writes = $writes;
        $adapter->failRead = $failRead;
        $adapter->throwOnEof = $throwOnEof;

        $result = LockedFileReplacement::attempt($stream, $original, 'changed bytes');

        check($result === $expected, "$label: got $result->name");
        check_locked_bytes($stream, $other, $expectedBytes, $label);
    } finally {
        fclose($stream);
        fclose($other);
    }
}

check_replacement('long original', "a\0b");
check_replacement('long original', '');
check_replacement('', 'first contents');
echo "PASS locked-file replacement\n";

stream_wrapper_register('fault', FaultyFile::class);
check_failure('rejected write', [0, 0], LockedFileReplacement::OriginalIntact, 'original');
check_failure('partial write', [3, 0], LockedFileReplacement::OriginalIntact, 'original');
check_failure('failed verification', [0, 0], LockedFileReplacement::RecoveryUncertain, 'original', failRead: 0);
check_failure('unreadable partial write', [3, 0], LockedFileReplacement::OriginalIntact, 'original', failRead: 0);
check_failure('throw after prefix', [3, 'throw'], LockedFileReplacement::OriginalIntact, 'original');
check_failure('failed restoration', [3, 0, 1, 0], LockedFileReplacement::RecoveryUncertain, 'ohaginal');
check_failure('throw restoring', [3, 0, 'throw'], LockedFileReplacement::RecoveryUncertain, 'chaginal');
check_failure('short restore matches', [3, 0, 3, 0], LockedFileReplacement::RecoveryUncertain, 'original');
check_failure('failed read on first write', [3, 0], LockedFileReplacement::OriginalIntact, '', failRead: 0, initial: '');
check_failure(
    'read error after matching prefix',
    [10, 0],
    LockedFileReplacement::OriginalIntact,
    'changed',
    failRead: 7,
    initial: 'changed'
);
check_failure('throw collecting diagnostics', [3, 'throw'], LockedFileReplacement::OriginalIntact, 'original', throwOnEof: true);
echo "PASS locked-file recovery\n";
