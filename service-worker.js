const scope = self.registration.scope;
const cachePrefix = "zms-offline:" + scope + ":";
const offlineCache = cachePrefix + "v1";
const offlinePage = new URL("offline.html", scope).href;

self.addEventListener("install", event => {
  event.waitUntil(caches.open(offlineCache).then(cache => cache.add(offlinePage)));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith(cachePrefix) && key !== offlineCache)
    .map(key => caches.delete(key)))));
});

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url);
  if (event.request.mode !== "navigate" || !url.href.startsWith(scope)) return;
  event.respondWith(fetch(event.request).catch(async () => {
    return (await caches.match(offlinePage)) || Response.error();
  }));
});

self.addEventListener("push", event => {
  let message;
  try { message = event.data?.json(); } catch { return; }
  if (message?.data?.kind !== "zms-inbox") return;
  event.waitUntil(self.registration.showNotification("ZMS · Digital Program", {
    body: "You have a new notification. لديك إشعار جديد.",
    icon: new URL("assets/app-icon-192.png", scope).href,
    tag: message.data.key
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(clients => {
    const existing = clients.find(client => client.url.startsWith(scope));
    return existing ? existing.focus() : self.clients.openWindow(scope);
  }));
});
