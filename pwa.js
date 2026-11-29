/* DegenKings PWA: keep live data network-only and let the user apply updates. */
(function () {
  'use strict';

  var offlineNotice = document.getElementById('pwaOfflineNotice');
  var updateNotice = document.getElementById('pwaUpdateNotice');
  var updateButton = document.getElementById('pwaUpdateButton');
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

  function showWaitingUpdate() {
    updateNotice.hidden = !(registration && registration.waiting && navigator.serviceWorker.controller);
  }

  updateButton.addEventListener('click', function () {
    if (updateActivatedElsewhere) {
      window.location.reload();
      return;
    }
    if (!registration || !registration.waiting) return;
    applyingUpdate = true;
    updateButton.disabled = true;
    registration.waiting.postMessage({ type: 'SKIP_WAITING' });
  });

  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (applyingUpdate) {
      window.location.reload();
    } else if (hadController) {
      /* Another tab applied the update. Keep this session until the user reloads. */
      updateActivatedElsewhere = true;
      updateNotice.hidden = false;
    }
    hadController = true;
  });

  navigator.serviceWorker.register('/service-worker.js', { updateViaCache: 'none' }).then(function (reg) {
    registration = reg;
    showWaitingUpdate();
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
  }).catch(function (err) {
    console.warn('DegenKings offline support could not be registered:', err);
  });
})();
