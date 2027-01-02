/* Web Push handler imported by the generated service worker
 * (vite.config workbox.importScripts). Shows system notifications for
 * browsers/PWA when the app is in the background or closed. */
self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (err) {
    payload = { title: 'الثريا', body: event.data ? event.data.text() : '' };
  }
  const data = payload.data || {};
  const options = {
    body: payload.body || '',
    icon: payload.icon || '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag: payload.tag || data.chatId || data.callId || undefined,
    renotify: true,
    requireInteraction: data.type === 'call',
    data: data,
  };
  event.waitUntil(self.registration.showNotification(payload.title || 'الثريا', options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const fallbackUrl = data.type === 'call' ? '/?open=calls' : data.chatId ? '/?chatId=' + encodeURIComponent(data.chatId) : '/';
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        if ('focus' in client) {
          await client.focus();
          client.postMessage({ type: 'thuraya-push-open', data: data });
          return;
        }
      }
      if (self.clients.openWindow) await self.clients.openWindow(fallbackUrl);
    })()
  );
});
