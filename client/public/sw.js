const legacy = 'opengrokbot-shell-v1'
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => {
  event.waitUntil(Promise.all([caches.delete(legacy), self.clients.claim()]))
})
