/* DegenKings PWA: keep live data network-only and apply shell updates automatically. */
(function () {
  'use strict';

  var offlineNotice = document.getElementById('pwaOfflineNotice');
  var updateNotice = document.getElementById('pwaUpdateNotice');
  var updateButton = document.getElementById('pwaUpdateButton');
  var pageMeta = document.querySelector('meta[name="shell-version"]');
  var pageVersion = pageMeta ? pageMeta.content : '';
  var registration = null;
  var applyingUpdate = false;

  function showConnectionStatus() {
    offlineNotice.hidden = navigator.onLine && !DK.store.boardError;
  }

  DK.on(function (event) {
    if (event === 'board' || event === 'board-error') showConnectionStatus();
  });
  window.addEventListener('offline', showConnectionStatus);
  window.addEventListener('online', function () {
    showConnectionStatus();
    DK.refreshBoard(DK.store.date).catch(function () {});
  });
  showConnectionStatus();

  if (!('serviceWorker' in navigator)) return;
  var hadController = !!navigator.serviceWorker.controller;
  var updateActivatedElsewhere = false;

  var retryTimer = 0;
  function showUpdateBar() {
    updateActivatedElsewhere = true;
    updateNotice.hidden = false;
    /* The reader can close the sheet or drawer at any time: keep trying so
       the release applies by itself as soon as nothing is in progress. */
    if (retryTimer) return;
    retryTimer = window.setInterval(function () {
      if (applyingUpdate) {
        window.clearInterval(retryTimer);
        retryTimer = 0;
        return;
      }
      if (hasDraft()) return;
      window.clearInterval(retryTimer);
      retryTimer = 0;
      applyUpdate();
    }, 4000);
  }

  /* Reload only when the reader is not in the middle of something: no open
     sheet or bet slip drawer and no focused or filled field. An active slip
     is saved in localStorage and restored after the reload, so legs on the
     slip must never hold a release back (that left phones on old shells). */
  function hasDraft() {
    if (document.visibilityState !== 'visible') return true;
    var active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' ||
      active.tagName === 'SELECT' || active.isContentEditable)) return true;
    var sheet = document.getElementById('sheetRoot');
    if (sheet && sheet.classList.contains('open')) return true;
    var drawer = document.getElementById('slipDrawerRoot');
    if (drawer && drawer.classList.contains('open')) return true;
    var fields = document.querySelectorAll('input, textarea');
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (f.type === 'checkbox' || f.type === 'radio') continue;
      if (f.value && String(f.value).trim()) return true;
    }
    return false;
  }

  function applyUpdate() {
    if (hasDraft()) {
      showUpdateBar();
      return false;
    }
    applyingUpdate = true;
    window.location.reload();
    return true;
  }

  function tellWorker() {
    var sw = navigator.serviceWorker.controller || (registration && registration.active);
    if (sw) sw.postMessage({ type: 'CLIENT_READY', version: pageVersion });
  }

  function showWaitingUpdate() {
    updateNotice.hidden = !(registration && registration.waiting && navigator.serviceWorker.controller);
  }

  updateButton.addEventListener('click', function () {
    if (updateActivatedElsewhere || (registration && !registration.waiting)) {
      applyingUpdate = true;
      window.location.reload();
      return;
    }
    if (!registration || !registration.waiting) return;
    applyingUpdate = true;
    updateButton.disabled = true;
    registration.waiting.postMessage({ type: 'SKIP_WAITING' });
  });

  navigator.serviceWorker.addEventListener('message', function (event) {
    var data = event.data || {};
    if (data.type !== 'SHELL_UPDATED') return;
    /* Tell the new worker this page handles its own reload. A page from an
       older release cannot answer, so the worker reloads that one itself. */
    var sw = navigator.serviceWorker.controller || (registration && registration.active);
    if (sw) sw.postMessage({ type: 'CLIENT_ACK' });
    if (!data.version || data.version === pageVersion) return;
    applyUpdate();
  });

  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (applyingUpdate) {
      window.location.reload();
      return;
    }
    if (hadController) {
      /* A new worker has replaced the old one. Move to its shell when the
         reader has nothing in progress; otherwise keep the page and show the
         Update & Reload button. */
      applyUpdate();
    }
    hadController = true;
  });

  navigator.serviceWorker.register('/service-worker.js', { updateViaCache: 'none' }).then(function (reg) {
    registration = reg;
    showWaitingUpdate();
    tellWorker();
    reg.addEventListener('updatefound', function () {
      var worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', function () {
        if (worker.state === 'installed') showWaitingUpdate();
      });
    });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') reg.update().catch(function () {});
    });
    /* An app left open still picks up each pushed release within a minute. */
    window.setInterval(function () {
      if (document.visibilityState === 'visible') reg.update().catch(function () {});
    }, 60000);
  }).catch(function (err) {
    console.warn('DegenKings offline support could not be registered:', err);
  });
})();
