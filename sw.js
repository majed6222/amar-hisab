const C='hisab-v22',A=['./','index.html','manifest.webmanifest','my.webmanifest','icon-192.png'];
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(A.map(u=>new Request(u,{cache:'reload'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C&&x.startsWith('hisab-')).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||!(u.origin===location.origin||/^fonts\.(googleapis|gstatic)\.com$/.test(u.host)))return;
 if(u.pathname.endsWith('/Code.gs.txt'))return e.respondWith(fetch(u.href,{cache:'no-store'})); // always the newest sheet script, never a stored copy
 e.respondWith(caches.open(C).then(async c=>{const h=await c.match(e.request,{ignoreSearch:u.origin===location.origin}),n=fetch(e.request).then(r=>{if(r.ok)c.put(e.request,r.clone());return r});if(h){e.waitUntil(n.catch(()=>{}));return h}return n}))});
