// Keeps the interface and seen images on the device. Your data always comes from the server.
const CACHE = 'stubs-__BUILD__', IMAGES = 'stubs-images'
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.add('/'))) })
self.addEventListener('activate', e => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE && k !== IMAGES) await caches.delete(k)
  // Images are kept for speed, not for good: beyond a few thousand the oldest go.
  const images = await caches.open(IMAGES), seen = await images.keys()
  for (const old of seen.slice(0, Math.max(0, seen.length - 3000))) await images.delete(old)
  await self.clients.claim()
})()))
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url)
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return
  if (e.request.mode === 'navigate') return e.respondWith(fetch(e.request).catch(() => caches.match('/')))
  const name = u.pathname.startsWith('/a/') ? CACHE : u.pathname.startsWith('/img/') ? IMAGES : null
  if (name) e.respondWith(caches.open(name).then(async c => {
    const hit = await c.match(e.request)
    if (hit) return hit
    const res = await fetch(e.request)
    if (res.ok) c.put(e.request, res.clone())
    return res
  }))
})
