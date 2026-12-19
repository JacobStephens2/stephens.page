<?php

declare(strict_types=1);

require_once __DIR__ . '/locked_file.php';

/** Publishes Live try images to the manifest shared with the Dashboard. */
final class CommunityGallery
{
    private const MAX_ITEMS = 48;
    private const LIGHTHOUSE = [
        'id' => 'lighthouse',
        'file' => 'lighthouse.png',
        'url' => 'lighthouse.png',
        'prompt' => 'a lighthouse in a storm, gouache',
        'by' => 'Jacob Stephens',
        'ts' => 1753830660,
        'pinned' => true,
        'model' => 'gpt-image-2',
        'quality' => 'high',
        'size' => '1536x1024',
        'cost_usd' => null,
    ];

    /**
     * The prompt and display name have passed Live try request validation.
     *
     * @return array{id: string, file: string, url: string, prompt: string, by: string, ts: int,
     *     model: string, quality: string, size: string, cost_usd: ?float}|null
     */
    public static function publish(
        string $directory,
        string $payload,
        string $prompt,
        string $displayName,
        ?float $costUsd
    ): ?array {
        $bytes = base64_decode($payload, true);
        if ($bytes === false || strlen($bytes) < 64) {
            return null;
        }
        $extension = self::imageExtension($bytes);
        if ($extension === null) {
            error_log('inkvoke try: gallery reject non-image payload');
            return null;
        }

        try {
            if (!is_dir($directory) && !@mkdir($directory, 0775, true) && !is_dir($directory)) {
                error_log('inkvoke try: cannot create gallery dir');
                return null;
            }
            $manifest = @fopen($directory . '/manifest.json', 'c+');
            if ($manifest === false) {
                error_log('inkvoke try: cannot open gallery manifest');
                return null;
            }
            try {
                // The Dashboard locks this same inode before it reads or writes moderation state.
                if (!@flock($manifest, LOCK_EX)) {
                    error_log('inkvoke try: cannot lock gallery manifest');
                    return null;
                }
                return self::publishLocked($manifest, $directory, $bytes, $extension, $prompt, $displayName, $costUsd);
            } finally {
                fclose($manifest);
            }
        } catch (Throwable $error) {
            error_log('inkvoke try: gallery publication error: ' . $error->getMessage());
            return null;
        }
    }

    private static function imageExtension(string $bytes): ?string
    {
        if (str_starts_with($bytes, "\x89PNG\r\n\x1a\n")) {
            return 'png';
        }
        if (str_starts_with($bytes, "\xff\xd8\xff")) {
            return 'jpg';
        }
        if (str_starts_with($bytes, 'RIFF') && str_contains(substr($bytes, 0, 16), 'WEBP')) {
            return 'webp';
        }
        return null;
    }

    /** @param resource $manifest */
    private static function publishLocked(
        $manifest,
        string $directory,
        string $bytes,
        string $extension,
        string $prompt,
        string $displayName,
        ?float $costUsd
    ): ?array {
        $original = @stream_get_contents($manifest);
        if ($original === false) {
            error_log('inkvoke try: cannot read gallery manifest');
            return null;
        }
        $manifestJson = $original === '' ? "{\n    \"items\": []\n}\n" : $original;
        $data = json_decode($manifestJson, flags: JSON_BIGINT_AS_STRING | JSON_THROW_ON_ERROR);
        if (!$data instanceof stdClass || !is_array($data->items ?? null)) {
            error_log('inkvoke try: invalid gallery manifest');
            return null;
        }
        [$beforeItems, $itemJson, $afterItems] = self::splitManifest($manifestJson, count($data->items));
        $originalItems = [];
        foreach ($data->items as $index => $item) {
            if (!$item instanceof stdClass) {
                throw new UnexpectedValueException('invalid gallery manifest item');
            }
            $originalItems[spl_object_id($item)] = $itemJson[$index];
        }

        $now = time();
        $id = gmdate('Ymd-His', $now) . '-' . bin2hex(random_bytes(4));
        $filename = $id . '.' . $extension;
        $displayName = trim($displayName);
        $entry = [
            'id' => $id,
            'file' => $filename,
            'url' => 'gallery/' . $filename,
            'prompt' => trim(str_replace(['<', '>', '`'], '', mb_substr($prompt, 0, 160, 'UTF-8'))),
            'by' => $displayName === '' ? 'anonymous' : $displayName,
            'ts' => $now,
            'model' => 'gpt-image-2',
            'quality' => 'medium',
            'size' => '1024x1024',
            'cost_usd' => $costUsd,
        ];
        array_unshift($data->items, (object) $entry);
        [$data->items, $pruned] = self::retainItems($data->items);
        if ($data->items[0]->id !== $id) {
            return null;
        }
        $encodedItems = [];
        foreach ($data->items as $item) {
            $encodedItems[] = '        ' . ($originalItems[spl_object_id($item)] ?? self::encodeNewItem($item));
        }
        $encoded = $beforeItems . "[\n" . implode(",\n", $encodedItems) . "\n    ]" . $afterItems;

        $imagePath = $directory . '/' . $filename;
        if (!self::writeImage($imagePath, $bytes)) {
            error_log('inkvoke try: failed writing gallery image');
            return null;
        }
        if (!self::replaceManifest($manifest, $encoded)) {
            error_log('inkvoke try: failed writing gallery manifest');
            if (self::manifestIsUnchanged($manifest, $original) || self::replaceManifest($manifest, $original)) {
                self::unlinkImage($imagePath);
            } else {
                error_log('inkvoke try: failed restoring gallery manifest');
            }
            return null;
        }

        self::pruneImages($directory, $data->items, $pruned);
        return $entry;
    }

    /**
     * Find byte ranges in a validated manifest so retained fields keep their original JSON values.
     * Quoted strings are whole tokens, including any structural characters they contain.
     *
     * @return array{string, list<string>, string}
     */
    private static function splitManifest(string $json, int $itemCount): array
    {
        $depth = 0;
        $start = null;
        $end = null;
        $itemStart = null;
        $items = [];
        $previous = '';
        $beforePrevious = '';
        foreach (self::manifestTokens($json) as $offset => $token) {
            if ($depth === 1 && $token === '[' && $previous === ':' && json_decode($beforePrevious) === 'items') {
                $start = $offset;
                $end = null;
                $items = [];
            }
            if ($start !== null && $end === null && $offset > $start) {
                if ($depth === 2 && $token === '{') {
                    $itemStart = $offset;
                } elseif ($depth === 3 && $token === '}' && $itemStart !== null) {
                    $items[] = substr($json, $itemStart, $offset + 1 - $itemStart);
                    $itemStart = null;
                } elseif ($depth === 2 && $token === ']') {
                    $end = $offset + 1;
                }
            }
            if ($token === '[' || $token === '{') {
                $depth++;
            } elseif ($token === ']' || $token === '}') {
                $depth--;
            }
            $beforePrevious = $previous;
            $previous = $token;
        }
        if ($start === null || $end === null || count($items) !== $itemCount) {
            throw new UnexpectedValueException('invalid gallery manifest item list');
        }
        return [substr($json, 0, $start), $items, substr($json, $end)];
    }

    /** @return Generator<int, string> Structural tokens and whole strings from validated JSON. */
    private static function manifestTokens(string $json): Generator
    {
        $length = strlen($json);
        $offset = 0;
        while ($offset < $length) {
            $start = $offset + strcspn($json, '"[]{}:', $offset);
            if ($start === $length) {
                break;
            }
            $offset = $start + 1;
            if ($json[$start] === '"') {
                // A backslash escapes the next byte, including a quote or another backslash.
                while (true) {
                    $offset += strcspn($json, "\"\\", $offset);
                    if ($json[$offset++] === '"') {
                        break;
                    }
                    $offset++;
                }
            }
            yield $start => substr($json, $start, $offset - $start);
        }
    }

    private static function encodeNewItem(stdClass $item): string
    {
        $json = json_encode(
            $item,
            JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR
        );
        return str_replace("\n", "\n        ", $json);
    }

    /**
     * @param list<stdClass> $items
     * @return array{list<stdClass>, list<stdClass>}
     */
    private static function retainItems(array $items): array
    {
        $seen = [];
        $pinned = [];
        $unpinned = [];
        foreach ($items as $item) {
            $id = $item->id ?? '';
            $id = is_scalar($id) ? (string) $id : '';
            if ($id !== '') {
                if (isset($seen[$id])) {
                    continue;
                }
                $seen[$id] = true;
            }
            if (!empty($item->pinned) || $id === 'lighthouse') {
                $pinned[] = $item;
            } else {
                $unpinned[] = $item;
            }
        }
        if (!isset($seen['lighthouse'])) {
            $pinned[] = (object) self::LIGHTHOUSE;
        }

        $keep = max(0, self::MAX_ITEMS - count($pinned));
        return [array_merge(array_slice($unpinned, 0, $keep), $pinned), array_slice($unpinned, $keep)];
    }

    private static function writeImage(string $path, string $bytes): bool
    {
        $image = @fopen($path, 'xb');
        if ($image === false) {
            return false;
        }
        $complete = false;
        try {
            $complete = @fwrite($image, $bytes) === strlen($bytes) && @fflush($image);
        } finally {
            $complete = @fclose($image) && $complete;
            if (!$complete) {
                self::unlinkImage($path);
            }
        }
        if ($complete) {
            try {
                @chmod($path, 0664);
            } catch (Throwable $error) {
                error_log('inkvoke try: gallery image chmod error: ' . $error->getMessage());
            }
        }
        return $complete;
    }

    /** @param resource $manifest */
    private static function replaceManifest($manifest, string $bytes): bool
    {
        try {
            return replace_locked_file_contents($manifest, $bytes);
        } catch (Throwable $error) {
            error_log('inkvoke try: gallery manifest write error: ' . $error->getMessage());
            return false;
        }
    }

    /** @param resource $manifest */
    private static function manifestIsUnchanged($manifest, string $original): bool
    {
        try {
            return @stream_get_contents($manifest, offset: 0) === $original;
        } catch (Throwable $error) {
            error_log('inkvoke try: cannot verify gallery manifest: ' . $error->getMessage());
            return false;
        }
    }

    /**
     * @param list<stdClass> $retained
     * @param list<stdClass> $pruned
     */
    private static function pruneImages(string $directory, array $retained, array $pruned): void
    {
        $referenced = [];
        foreach ($retained as $item) {
            if (is_string($item->file ?? null)) {
                $referenced[$item->file] = true;
            }
            if (is_string($item->url ?? null) && str_starts_with($item->url, 'gallery/')) {
                $referenced[substr($item->url, strlen('gallery/'))] = true;
            }
        }
        foreach ($pruned as $item) {
            $file = $item->file ?? '';
            $url = $item->url ?? '';
            if (!is_string($file) || !is_string($url) || isset($referenced[$file])
                || ($url !== '' && !str_starts_with($url, 'gallery/'))
                || !preg_match('/^[a-zA-Z0-9._-]+\.(png|jpg|jpeg|webp)$/D', $file)
                || str_contains($file, '..')
            ) {
                continue;
            }
            self::unlinkImage($directory . '/' . $file);
        }
    }

    private static function unlinkImage(string $path): void
    {
        try {
            if (@is_file($path)) {
                @unlink($path);
            }
        } catch (Throwable $error) {
            error_log('inkvoke try: gallery image cleanup error: ' . $error->getMessage());
        }
    }
}
