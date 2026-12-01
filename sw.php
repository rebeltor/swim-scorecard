<?php
declare(strict_types=1);

/*
 * Service worker: keeps a copy of the app on each phone, so the page still opens after a
 * reload when the connection is down. Scorecards themselves are never cached here: the app
 * keeps unsent entries on the phone itself (see assets/js/app.js) and the server stays the
 * record of the meet. Browsers only run service workers on HTTPS sites (and localhost).
 */
require __DIR__ . '/src/bootstrap.php';

header('Content-Type: application/javascript; charset=utf-8');
header('Cache-Control: no-cache, max-age=0');
header('X-Content-Type-Options: nosniff');

$version = Assets::version();
$shell = Assets::shell();
?>
'use strict';

const VERSION = <?= json_encode($version) ?>;
const SHELL = <?= json_encode($shell, JSON_UNESCAPED_SLASHES | JSON_HEX_TAG) ?>;
const CACHE = 'swim-shell-' + VERSION;
const PAGE_TIMEOUT_MS = 4000;
const SCOPE = self.registration.scope;
const SCOPE_PATH = new URL(SCOPE).pathname;
const PAGE = new URL('./', SCOPE).href;

// The page and the version-stamped files must all be saved, or this copy isn't installed
// and the phone keeps using its previous copy. Fonts and the logo are best effort.
function required(path) {
  return path === './' || path.indexOf('?v=') !== -1;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map(async (path) => {
      const url = new URL(path, SCOPE).href;
      try {
        const response = await fetch(url, { cache: 'reload', credentials: 'same-origin' });
        if (!response.ok) throw new Error(url + ' answered ' + response.status);
        await cache.put(url, await clean(response));
      } catch (error) {
        if (required(path)) throw error;
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter((name) => name.startsWith('swim-shell-') && name !== CACHE)
      .map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url.startsWith(SCOPE)) return;
  const path = new URL(request.url).pathname.slice(SCOPE_PATH.length);
  if (request.mode === 'navigate') {
    // The app page. Google sign-in (auth.php) always goes to the server.
    if (path === '' || path === 'index.php') event.respondWith(page(request));
    return;
  }
  if (path.startsWith('assets/')) event.respondWith(asset(request));
  // api.php is never cached: scorecards always come from the server.
});

/** The live page when the server answers in time, the saved copy when it doesn't. */
async function page(request) {
  const cache = await caches.open(CACHE);
  const network = fetch(request).then(async (response) => {
    if (response.ok) await cache.put(PAGE, await clean(response.clone()));
    return response;
  });
  try {
    const response = await within(network, PAGE_TIMEOUT_MS);
    if (response.status >= 502 && response.status <= 504) {
      const saved = await cache.match(PAGE);
      if (saved) return saved;
    }
    return response;
  } catch (error) {
    network.catch(() => {}); // an answer that arrives late still refreshes the saved copy
    const saved = await cache.match(PAGE);
    return saved || network;
  }
}

/** Version-stamped files never change, so the saved copy is used whenever there is one. */
async function asset(request) {
  const cache = await caches.open(CACHE);
  const saved = await cache.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') {
    cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

/** Browsers refuse a saved page that came from a redirect, so keep only the final answer. */
async function clean(response) {
  if (!response.redirected) return response;
  const body = await response.blob();
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

function within(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}
