/*
 * The notification service worker.
 *
 * Safari — on macOS and on iOS — cannot construct a Notification object; the
 * only page-side way to raise a system notification there is
 * ServiceWorkerRegistration.showNotification, which a page can only call once it
 * has a registration. This file is that registration. It adds no offline cache
 * and intercepts no fetches: the app is one page whose assets change with every
 * deploy, so a cache here would only serve stale code.
 *
 * A click on a notification focuses the app instead of leaving the user on an
 * empty window; unlike Chromium's `new Notification`, a service-worker
 * notification has no page-side onclick, so the only chance to react to the
 * click is this event.
 */

'use strict'

self.addEventListener('install', () => {
  /* A new deploy should take over immediately rather than wait for every tab to
     close: this worker has no state worth keeping. */
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = (event.notification.data && event.notification.data.url) || './'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus()
      }
      if (self.clients.openWindow) return self.clients.openWindow(target)
      return null
    }),
  )
})
