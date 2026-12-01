<?php
declare(strict_types=1);

/**
 * The files that make up the app in the browser, and the list a phone keeps so the
 * app still opens without a connection (see sw.php).
 */
final class Assets
{
    /** Files the page loads with a version stamp, so browsers fetch new copies after an update. */
    private const VERSIONED = [
        'assets/img/icon.svg',
        'assets/css/app.css',
        'assets/js/vue.global.prod.js',
        'assets/js/qrcode.js',
        'assets/js/icons.js',
        'assets/js/scoring.js',
        'assets/js/app.js',
    ];

    /** The file's address with its version stamp, for use in the page. */
    public static function url(string $path): string
    {
        $file = self::root() . '/' . $path;
        return $path . '?v=' . (is_file($file) ? filemtime($file) : '1');
    }

    /**
     * Everything the phone needs to open the app offline, relative to the app folder:
     * the page itself, the stamped files, and the files loaded by plain name
     * (the logo on the start screen and the fonts named in app.css).
     */
    public static function shell(): array
    {
        $plain = ['assets/img/icon.svg'];
        foreach (glob(self::root() . '/assets/fonts/*.woff2') ?: [] as $font) {
            $plain[] = 'assets/fonts/' . basename($font);
        }
        return array_values(array_unique(array_merge(['./'], array_map([self::class, 'url'], self::VERSIONED), $plain)));
    }

    /** Changes whenever the app is updated or its settings change, so phones refresh their copy. */
    public static function version(): string
    {
        $parts = [];
        foreach (['index.php', 'sw.php', 'config.php'] as $file) {
            $path = self::root() . '/' . $file;
            $parts[] = $file . '@' . (is_file($path) ? filemtime($path) : 0);
        }
        return substr(sha1(implode('|', array_merge($parts, self::shell()))), 0, 12);
    }

    private static function root(): string
    {
        return dirname(__DIR__);
    }
}
