'use strict';

/* Increment for every app-shell release, including changes to any file in SHELL.
   A new worker installs a complete version before replacing the old one. */
var CACHE_PREFIX = 'degenkings-shell-';
var CACHE_VERSION = CACHE_PREFIX + 'v138';
/* Player and team logs use stale-while-revalidate. This cache is separate from
   the shell cache so it survives shell releases. Live odds and board routes
   stay network-only. */
var LOG_CACHE = 'degenkings-log-cache-v1';
/* Script and style URLs carry the release tag. A cached copy under an older tag
   can sit in a proxy, so a fresh tag is the only way to be sure the browser
   installs the bytes that were just written. Bump it with CACHE_VERSION. */
var V = '?v=138';
var SHELL = [
  '/index.html', '/styles.css' + V, '/data.js' + V, '/props.js' + V, '/live.js' + V, '/app.js' + V, '/pwa.js' + V,
  '/manifest.webmanifest', '/assets/icons/apple-touch-icon.png', '/assets/icons/icon-192.png',
  '/assets/icons/icon-512.png', '/assets/icons/icon-maskable-512.png',
  '/assets/leagues/nba.png', '/assets/leagues/nfl.png', '/assets/leagues/nhl.png',
  '/assets/leagues/mlb.png', '/assets/leagues/soccer.png', '/assets/leagues/ufc.png'
];

/* Clients that answered the new worker, or that already run its shell. */
var handledClients = {};
var readyClients = {};

self.addEventListener('install', function (event) {
  event.waitUntil(caches.open(CACHE_VERSION).then(function (cache) {
    return cache.addAll(SHELL.map(function (url) {
      return new Request(url, { cache: 'reload' });
    }));
  }).then(function () {
    /* Take over at once: the next page load uses this shell without a tap. */
    return self.skipWaiting();
  }));
});

self.addEventListener('activate', function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (key) {
      return key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_VERSION;
    }).map(function (key) { return caches.delete(key); }));
  }).then(function () {
    return self.clients.claim();
  }).then(function () {
    return self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  }).then(function (list) {
    list.forEach(function (client) {
      try { client.postMessage({ type: 'SHELL_UPDATED', version: CACHE_VERSION }); } catch (e) {}
    });
    /* A current page answers with CLIENT_READY or CLIENT_ACK. A page from an
       older release cannot, so reload it onto this shell after a short wait. */
    return new Promise(function (resolve) { setTimeout(resolve, 1500); });
  }).then(function () {
    return self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  }).then(function (list) {
    return Promise.all(list.map(function (client) {
      if (handledClients[client.id] || readyClients[client.id] === CACHE_VERSION) return null;
      if (typeof client.navigate !== 'function') return null;
      return client.navigate(client.url).catch(function () {});
    }));
  }));
});

self.addEventListener('message', function (event) {
  var data = event.data || {};
  var id = event.source && event.source.id;
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  else if (data.type === 'CLIENT_ACK' && id) handledClients[id] = true;
  else if (data.type === 'CLIENT_READY' && id) readyClients[id] = String(data.version || '');
});

function staleLogResponse(event, request) {
  var cacheP = caches.open(LOG_CACHE);
  /* Start the network refresh now and keep the worker alive for it even when
     a cached log is returned immediately. */
  var updateP = cacheP.then(function (cache) {
    return fetch(request).then(function (response) {
      if (response && response.ok) {
        return cache.put(request, response.clone()).then(function () { return response; });
      }
      return response;
    });
  });
  event.waitUntil(updateP.catch(function () {}));
  return cacheP.then(function (cache) {
    return cache.match(request).then(function (cached) {
      return cached || updateP;
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  /* Previously viewed player and team logs: stale-while-revalidate. Live
     odds, scores, props and every other API route stay network-only. */
  if (url.pathname === '/api/player' || url.pathname === '/api/team') {
    event.respondWith(staleLogResponse(event, request));
    return;
  }
  if (url.pathname.indexOf('/api/') === 0) return;

  /* Only known shell files are cached. Navigation to the app root uses the
     matching version of the shell; all other requests stay on the network. */
  var path = url.pathname === '/' ? '/index.html' : url.pathname + url.search;
  if (SHELL.indexOf(path) === -1) return;
  event.respondWith(caches.open(CACHE_VERSION).then(function (cache) {
    return cache.match(path).then(function (response) {
      return response || fetch(request);
    });
  }));
});
