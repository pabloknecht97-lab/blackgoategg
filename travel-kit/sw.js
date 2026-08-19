// 申根随行 — Service Worker
const CACHE = 'schengen-go-v2';
const ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.json',
  './icons/icon.svg',
  // 随行宠物 sprite（AI 生成漫画风）
  './assets/pets/hero-open.png',
  './assets/pets/hero-blink.png',
  './assets/pets/parrot-open.png',
  './assets/pets/parrot-blink.png',
  './assets/pets/panda-open.png',
  './assets/pets/panda-blink.png',
  './assets/pets/scene-vault-open.png',
  './assets/pets/scene-vault-blink.png',
  './assets/pets/scene-tax-open.png',
  './assets/pets/scene-tax-blink.png',
  './assets/pets/scene-toll-open.png',
  './assets/pets/scene-toll-blink.png'
];

// Install: 缓存所有静态资源
self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

// Activate: 清理旧缓存
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Fetch: Cache-First，保底离线可用
self.addEventListener('fetch', e => {
  // 只缓存同源 GET 请求
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin) return;

  e.respondWith(
    caches.match(e.request).then(cached =>
      cached || fetch(e.request).then(res => {
        // 静默缓存新的同源资源
        if (res.ok && res.type === 'basic') {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      }).catch(() => {
        // 离线时图片类返回占位
        if (e.request.destination === 'image') {
          return new Response(
            '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><rect fill="#e2e8f0" width="200" height="200"/><text fill="#94a3b8" x="50%" y="50%" text-anchor="middle" dy=".3em" font-size="14">离线</text></svg>',
            { headers: { 'Content-Type': 'image/svg+xml' } }
          );
        }
        return new Response('离线', { status: 503 });
      })
    )
  );
});
