/* Hivelane 서비스 워커: 웹 푸시만 처리한다(오프라인 캐시 없음). v6 */
/** 떴음(shown)·눌렀음(opened)을 서버에 알린다. 맥에 떴다는 답이 없으면 서버가 휴대폰으로 바로 보낸다 */
const ack = (id, what) => (id ? fetch('/api/notice/ack', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hivelane': '1' }, body: JSON.stringify({ id, what }) }).catch(() => {}) : Promise.resolve());
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Hivelane', body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'Hivelane';
  const full = {
    body: d.body || '',
    tag: d.tag || undefined,
    // 같은 tag 로 갱신돼도 다시 울리게(휴대폰에서 소리·진동)
    renotify: !!d.tag,
    vibrate: [200, 100, 200],
    // 사람 확인 필요·실패는 직접 닫을 때까지 남김
    requireInteraction: d.level === 'crit',
    icon: '/icon-192.png',
    badge: '/badge-mono-96.png',
    data: { url: d.url || '/', id: d.id },
  };
  e.waitUntil((async () => {
    // 다른 기기에서 이미 확인한 알림은 지운다
    if (Array.isArray(d.drop) && d.drop.length) { try { for (const n of await self.registration.getNotifications()) if (d.drop.includes(n.tag)) n.close(); } catch { /* 지원 안 함 */ } }
    // 그 대화를 지금 보고 있는 창이 있으면 띄우지 않는다(서버도 거르지만 한 번 더)
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const hash = (d.url || '').includes('#') ? '#' + d.url.split('#')[1] : '';
    if (hash && (hash.startsWith('#team-') || hash === '#po') && wins.some((c) => c.focused && c.visibilityState === 'visible' && new URL(c.url).hash.split('/')[0] === hash)) {
      wins.forEach((c) => c.postMessage({ type: 'hl-push', title, shown: 'skipped-viewing' }));
      await ack(d.id, 'opened');
      return;
    }
    // 표시 옵션을 못 받아들이는 기기도 있어 실패하면 최소 옵션으로 다시 띄운다
    let shown = 'full';
    try { await self.registration.showNotification(title, full); }
    catch (err) {
      shown = 'basic: ' + (err && err.message);
      await self.registration.showNotification(title, { body: full.body, data: full.data });
    }
    await ack(d.id, 'shown');
    // 열려 있는 화면에 「도착」을 알린다(설정 › 알림 점검용)
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    list.forEach((c) => c.postMessage({ type: 'hl-push', title, shown }));
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const raw = (e.notification.data && e.notification.data.url) || '/';
  const url = new URL(raw, self.location.origin).href;
  e.waitUntil((async () => {
    void ack(e.notification.data && e.notification.data.id, 'opened');
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of list) {
      if (new URL(c.url).origin === self.location.origin) {
        await c.focus();
        if ('navigate' in c) { try { await c.navigate(url); } catch { /* 다른 문서면 무시 */ } }
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
