<?php

declare(strict_types=1);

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
        $data = $original === '' ? (object) ['items' => []] : json_decode($original, flags: JSON_THROW_ON_ERROR);
        if (!$data instanceof stdClass || !is_array($data->items ?? null)) {
            error_log('inkvoke try: invalid gallery manifest');
            return null;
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
        $encoded = json_encode(
            $data,
            JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT | JSON_THROW_ON_ERROR
        ) . "\n";

        $imagePath = $directory . '/' . $filename;
        if (!self::writeImage($imagePath, $bytes)) {
            error_log('inkvoke try: failed writing gallery image');
            return null;
        }
        if (!self::replaceManifest($manifest, $encoded)) {
            error_log('inkvoke try: failed writing gallery manifest');
            if (self::replaceManifest($manifest, $original)) {
                self::unlinkImage($imagePath);
            } else {
                error_log('inkvoke try: failed restoring gallery manifest');
            }
            return null;
        }

        self::pruneImages($directory, $data->items, $pruned);
        return $entry;
    }

    /** @param list<mixed> $items
     *  @return array{list<stdClass>, list<stdClass>}
     */
    private static function retainItems(array $items): array
    {
        $seen = [];
        $pinned = [];
        $unpinned = [];
        foreach ($items as $item) {
            if (!$item instanceof stdClass) {
                throw new UnexpectedValueException('invalid gallery manifest item');
            }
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
            @chmod($path, 0664);
        }
        return $complete;
    }

    /** @param resource $manifest */
    private static function replaceManifest($manifest, string $bytes): bool
    {
        try {
            $length = strlen($bytes);
            // Keep the old tail until the replacement has been written and flushed in full.
            return @rewind($manifest)
                && @fwrite($manifest, $bytes) === $length
                && @fflush($manifest)
                && @ftruncate($manifest, $length);
        } catch (Throwable $error) {
            error_log('inkvoke try: gallery manifest write error: ' . $error->getMessage());
            return false;
        }
    }

    /** @param list<stdClass> $retained
     *  @param list<stdClass> $pruned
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
            $path = $directory . '/' . $file;
            if (is_file($path)) {
                self::unlinkImage($path);
            }
        }
    }

    private static function unlinkImage(string $path): void
    {
        try {
            @unlink($path);
        } catch (Throwable $error) {
            error_log('inkvoke try: gallery image cleanup error: ' . $error->getMessage());
        }
    }
}
