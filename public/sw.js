/* Cognote PWA Service Worker
 *
 * 策略：
 *  - 应用外壳（index.html/style.css/app.js/markdown.js/图标）：stale-while-revalidate
 *  - 页面导航：network-first，离线时回退到缓存的应用外壳
 *  - 笔记图片/附件（/api/file）：cache-first（有上限，超出按写入顺序淘汰）
 *  - 其余 API（目录树/正文/搜索）：直连网络，避免展示过期或越权内容
 */
'use strict';

const CACHE = 'cognote-shell-v1';
const RUNTIME = 'cognote-runtime-v1';
const SHELL = [
  '/',
  '/index.html',
  '/style.css',
  '/app.js',
  '/markdown.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
];
const RUNTIME_LIMIT = 240;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      Promise.all(
        SHELL.map((url) =>
          // 单个失败不阻塞安装（例如未登录时 /index.html 可能返回登录页）
          fetch(url, { credentials: 'include' })
            .then((res) => (res && res.ok ? cache.put(url, res.clone()) : null))
            .catch(() => null)
        )
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE && k !== RUNTIME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

function isStaticAsset(url) {
  return (
    url.pathname === '/' ||
    url.pathname === '/index.html' ||
    /^\/(style\.css|app\.js|markdown\.js|manifest\.webmanifest)$/.test(url.pathname) ||
    url.pathname.startsWith('/icons/') ||
    url.pathname.startsWith('/vendor/')
  );
}

async function trimRuntime(cache) {
  const keys = await cache.keys();
  if (keys.length <= RUNTIME_LIMIT) return;
  for (const req of keys.slice(0, keys.length - RUNTIME_LIMIT)) {
    await cache.delete(req);
  }
}

// 把响应复制成可缓存副本（服务端对静态资源设置了 no-store）
async function cacheable(res) {
  const body = await res.clone().arrayBuffer();
  const headers = new Headers(res.headers);
  headers.delete('cache-control');
  headers.delete('pragma');
  headers.delete('expires');
  return new Response(body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;

  // 导航请求：联网优先，断网回退缓存外壳
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then(async (res) => {
          // 只缓存应用主页（登录页不写入外壳缓存）
          if (res.ok && (url.pathname === '/' || url.pathname === '/index.html')) {
            try {
              const text = await res.clone().text();
              if (!/id="login-form"/.test(text)) {
                const headers = new Headers(res.headers);
                ['cache-control', 'pragma', 'expires'].forEach((h) => headers.delete(h));
                const cache = await caches.open(CACHE);
                await cache.put('/', new Response(text, { status: 200, headers }));
              }
            } catch { /* 忽略 */ }
          }
          return res;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE);
          return (await cache.match('/')) || (await cache.match('/index.html')) || Response.error();
        })
    );
    return;
  }

  // 附件/图片：网络优先（同名文件覆盖后不会看到旧图），断网回退缓存
  if (url.pathname === '/api/file') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(RUNTIME);
        try {
          const res = await fetch(req);
          if (res.ok) {
            try {
              await cache.put(req, await cacheable(res));
              await trimRuntime(cache);
            } catch { /* 忽略 */ }
          }
          return res;
        } catch (err) {
          const hit = await cache.match(req);
          return hit || Response.error();
        }
      })()
    );
    return;
  }

  // 其它 API：直连
  if (url.pathname.startsWith('/api/')) return;

  // 静态资源：缓存优先 + 后台更新
  if (isStaticAsset(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const hit = await cache.match(req, { ignoreSearch: true });
        const network = fetch(req)
          .then(async (res) => {
            if (res.ok) {
              try {
                await cache.put(req, await cacheable(res));
              } catch { /* 忽略 */ }
            }
            return res;
          })
          .catch(() => hit);
        return hit || network;
      })()
    );
  }
});

// 允许页面在登录后主动清缓存（例如退出登录时）
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'clear-caches') {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
    );
  }
});
