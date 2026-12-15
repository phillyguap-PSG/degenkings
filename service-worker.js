'use strict';

/* Increment for every app-shell release, including changes to any file in SHELL.
   A new worker installs a complete version before replacing the old one. */
var CACHE_PREFIX = 'degenkings-shell-';
var CACHE_VERSION = CACHE_PREFIX + 'v113';
/* Script and style URLs carry the release tag. A cached copy under an older tag
   can sit in a proxy, so a fresh tag is the only way to be sure the browser
   installs the bytes that were just written. Bump it with CACHE_VERSION. */
var V = '?v=113';
var SHELL = [
  '/index.html', '/styles.css' + V, '/data.js' + V, '/props.js' + V, '/live.js' + V, '/app.js' + V, '/pwa.js' + V,
  '/manifest.webmanifest', '/assets/icons/apple-touch-icon.png', '/assets/icons/icon-192.png',
  '/assets/icons/icon-512.png', '/assets/icons/icon-maskable-512.png',
  '/assets/leagues/nba.png', '/assets/leagues/nfl.png', '/assets/leagues/nhl.png',
  '/assets/leagues/mlb.png', '/assets/leagues/soccer.png', '/assets/leagues/ufc.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(caches.open(CACHE_VERSION).then(function (cache) {
    return cache.addAll(SHELL.map(function (url) {
      return new Request(url, { cache: 'reload' });
    }));
  }));
});

self.addEventListener('activate', function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (key) {
      return key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_VERSION;
    }).map(function (key) { return caches.delete(key); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.indexOf('/api/') === 0) return;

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
