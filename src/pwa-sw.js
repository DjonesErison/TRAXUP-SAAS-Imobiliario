/* Service worker do app: não guarda dados em cache; só mostra as notificações. */
self.addEventListener('fetch', () => {});
self.addEventListener('push', e => {
  let d = {}; try { d = e.data.json(); } catch (x) { }
  e.waitUntil(self.registration.showNotification(d.titulo || 'TRAXUP Imob', { body: d.corpo || '', tag: d.tag, icon: '/app-icon-192.png' }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => { const c = cs.find(x => new URL(x.url).pathname === '/app'); return c ? c.focus() : self.clients.openWindow('/app'); }));
});
