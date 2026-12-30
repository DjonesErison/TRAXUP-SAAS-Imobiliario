/* Service worker do app: não guarda dados em cache; só mostra as notificações. */
self.addEventListener('fetch', () => {});
// versão nova assume na hora, sem esperar o app ser fechado
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
// guarda o último aviso neste aparelho: o app mostra mesmo se o celular não repassar o toque
const guardar = d => caches.open('traxup-aviso').then(c => c.put('/aviso-aberto', new Response(JSON.stringify(d))));
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch (x) { }
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.titulo || 'TRAXUP Imob', { body: d.corpo || '', tag: d.tag, icon: '/app-icon-192.png', data: d }),
    d.titulo ? guardar(d).then(() => self.clients.matchAll({ type: 'window' })).then(cs => cs.forEach(c => c.postMessage('aviso'))) : null
  ]));
});
// o toque guarda o aviso neste aparelho e o app mostra o texto completo (nada vai no endereço)
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const d = e.notification.data;
    if (d) await guardar(d);
    const c = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find(x => new URL(x.url).pathname === '/app');
    if (c) { c.postMessage('aviso'); return c.focus(); }
    return self.clients.openWindow('/app');
  })());
});
