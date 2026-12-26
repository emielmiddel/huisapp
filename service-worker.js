/* Huis-app service worker.
   Let op: als je al een eigen service-worker.js in productie had met custom
   caching-logica, kijk dan of je die hier nog in moet zetten — dit bestand is
   opnieuw opgebouwd in deze sessie en bevat alleen wat nodig is om de app
   installeerbaar te houden plus de nieuwe pushmeldingen hieronder. */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

/* --- Pushmeldingen --- */
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = {}; }
  const titel = data.titel || data.title || "Huis-app";
  const opties = {
    body: data.body || "",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: data.tag || "huisapp-herinnering",
    data: { url: data.url || "/", type: data.type || null }
  };
  event.waitUntil(self.registration.showNotification(titel, opties));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const payload = event.notification.data || {};
  event.waitUntil(
    (async () => {
      const alleClients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of alleClients) {
        if ("focus" in client) {
          await client.focus();
          if (payload.type === "weekendplanning") {
            client.postMessage({ type: "open-weekendplanning" });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(payload.url || "/");
      }
    })()
  );
});
