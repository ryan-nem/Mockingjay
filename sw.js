/* Mockingjay service worker: shows push notifications and opens the app when one is tapped.
 * It doesn't cache pages, so app updates still load straight from GitHub Pages. */
'use strict';

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

// Safari (iPhone, iPad, Mac) must show a notification for every push.
var UA = self.navigator.userAgent || '';
var IS_IOS = /iphone|ipad|ipod|macintosh/i.test(UA) && /safari/i.test(UA) && !/chrome|crios|android|edg/i.test(UA);

self.addEventListener('push', function (event) {
  var p = {};
  try { p = event.data ? event.data.json() : {}; } catch (e) { p = {}; }
  var d = p.data || {}, n = p.notification || {};
  var title = String(d.title || n.title || 'Mockingjay');
  var body = String(d.body || n.body || '');
  var tag = String(d.tag || 'mockingjay');
  var url = String(d.url || './');
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (wins) {
    // Skip a chat buzz while the app is open on screen (not on iPhone, which
    // requires every push to show a notification).
    var open = wins.some(function (c) { return c.visibilityState === 'visible'; });
    if (open && tag === 'chat' && !IS_IOS) return;
    return self.registration.showNotification(title, {
      body: body, tag: tag, renotify: true,
      icon: 'icons/icon-192.png', badge: 'icons/icon-192.png',
      data: { url: url }
    });
  }));
});

self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (wins) {
    for (var i = 0; i < wins.length; i++) {
      if ('focus' in wins[i]) {
        wins[i].postMessage({ type: 'open', url: url });
        return wins[i].focus();
      }
    }
    return self.clients.openWindow(new URL(url, self.registration.scope).href);
  }));
});
