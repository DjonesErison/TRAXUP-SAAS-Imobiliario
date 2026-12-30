/* Service worker do app: não guarda dados em cache; só mostra as notificações. */
self.addEventListener('fetch', () => {});
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch (x) { }
  e.waitUntil(self.registration.showNotification(d.titulo || 'TRAXUP Imob', { body: d.corpo || '', tag: d.tag, icon: '/app-icon-192.png', data: d }));
});
// o toque guarda o aviso neste aparelho e o app mostra o texto completo (nada vai no endereço)
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const d = e.notification.data;
    if (d) await (await caches.open('traxup-aviso')).put('/aviso-aberto', new Response(JSON.stringify(d)));
    const c = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).find(x => new URL(x.url).pathname === '/app');
    if (c) { c.postMessage('aviso'); return c.focus(); }
    return self.clients.openWindow('/app');
  })());
});
