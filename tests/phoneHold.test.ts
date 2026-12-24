import { afterEach, describe, expect, it, vi } from 'vitest';
import * as webpush from 'web-push';
import { bus } from '../server/bus.ts';
import { parseMac, readMac, type MacState } from '../server/notify/activity.ts';
import { AppNotifier, type Notice } from '../server/notify/index.ts';
import { testEnv } from './helpers.ts';

vi.mock('web-push', async (orig) => ({ ...(await orig<typeof import('web-push')>()), sendNotification: vi.fn(async () => ({ statusCode: 201 })) }));

const SEC = 1000, MIN = 60_000;
const USING: MacState = { idleMs: 5 * SEC, locked: false };
const offs: (() => void)[] = [];
afterEach(() => { offs.splice(0).forEach((f) => f()); vi.mocked(webpush.sendNotification).mockClear(); });

function setup(o: { app?: boolean; macSub?: boolean; ack?: boolean } = {}, env = testEnv(), at = 1_800_000_000_000) {
  const { cfg, store } = env;
  const s = { now: at, mac: USING as MacState | null };
  if (!store.pushSubs().length) {
    store.addPushSub('https://push/phone', { p256dh: 'a', auth: 'b' }, 'Android · Chrome');
    if (o.macSub) store.addPushSub('https://push/mac', { p256dh: 'a', auth: 'b' }, 'Macintosh · Chrome');
  }
  const make = () => { const x = new AppNotifier(store, cfg.home, { now: () => s.now, read: async () => s.mac }); if (o.app !== false) x.desktopOnline(1); return x; };
  const n = make();
  const mac: { id?: string; title: string }[] = [];
  offs.push(bus.onEvent((e) => { if (e.type === 'notice') { mac.push(e.notice); if (o.ack !== false) n.shownOnMac(e.notice.id!); } }));
  const sent = (to: string) => vi.mocked(webpush.sendNotification).mock.calls.filter((c) => c[0].endpoint === `https://push/${to}`).map((c) => JSON.parse(String(c[1])) as { title: string; body: string; tag?: string; url: string; drop?: string[]; id: string });
  const later = async (ms: number) => { s.now += ms; await n.tick(); };
  return { env, store, s, n, make, mac, phone: () => sent('phone'), macPush: () => sent('mac'), later };
}
const ask = (id: string, x: Partial<Notice> = {}): Notice => ({ title: '사람 확인 필요', body: `${id} 질문`, level: 'crit', url: `/#team-${id}`, tag: `ask-${id}`, scope: `team:${id}`, ...x });
const info = (id: string): Notice => ({ title: `${id} 답변`, body: '끝', level: 'good', url: `/#team-${id}`, tag: `ans-${id}`, scope: `team:${id}` });

describe('PC 를 쓰는 중에는 휴대폰 알림 미루기', () => {
  it('PC 를 쓰는 중: 맥에 바로 · 휴대폰은 3분 안에 확인하지 않을 때 한 번만', async () => {
    const e = setup();
    await e.n.send(info('a'));
    expect(e.mac).toHaveLength(1);
    await e.later(2 * MIN + 59 * SEC);
    expect(e.phone()).toHaveLength(0);
    await e.later(1 * SEC);
    expect(e.phone().map((p) => p.title)).toEqual(['Hivelane · a 답변']);
    await e.later(10 * MIN);
    expect(e.phone()).toHaveLength(1);
  });

  it('맥 잠금 · 2분 넘게 입력 없음 · 상태를 모름: 둘 다 바로', async () => {
    for (const mac of [{ idleMs: 0, locked: true }, { idleMs: 2 * MIN, locked: false }, null]) {
      const e = setup();
      vi.mocked(webpush.sendNotification).mockClear();
      e.s.mac = mac;
      await e.n.send(info('a'));
      expect(e.mac).toHaveLength(1);
      expect(e.phone()).toHaveLength(1);
      expect(e.n.hold.list()).toHaveLength(0);
      offs.splice(0).forEach((f) => f());
    }
  });

  it('휴대폰에서 쓰는 중: 맥에는 안 보내고 휴대폰에 바로 · 보고 있는 대화는 생략 · 맥을 더 나중에 만졌으면 PC 쪽', async () => {
    const e = setup({ macSub: true });
    e.n.presence('phone-1', 'team:z', { phone: true, idleMs: 1000, active: true });
    await e.n.send(info('a'));
    expect(e.mac).toHaveLength(0);
    expect(e.macPush()).toHaveLength(0);
    expect(e.phone()).toHaveLength(1);
    await e.n.send(info('z'));
    expect(e.phone()).toHaveLength(1);
    e.n.presence('phone-1', null, { phone: true, idleMs: 60 * SEC, active: true });
    await e.n.send(info('b'));
    expect(e.mac).toHaveLength(1);
    expect(e.phone()).toHaveLength(1);
  });

  it('확인하면 취소: 대화를 엶 · 알림을 누름 · 그 질문이 끝남', async () => {
    const e = setup();
    const p = e.store.insertProject({ name: 'p', path: '/tmp', base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: 'tpl-dev' });
    const t = e.store.insertTeam({ name: 'x', project_id: p.id } as never);
    await e.n.send(info('a')); await e.n.send(info('b')); await e.n.send(ask(t.id)); await e.n.send(info('c'));
    e.n.presence('mac-app', 'team:a', { idleMs: 0, active: true });
    e.n.seen({ id: e.mac[1]!.id! });
    expect(e.n.hold.list().map((h) => h.notice.tag)).toEqual([`ask-${t.id}`, 'ans-c']);
    await e.later(3 * MIN);
    // 답한 질문은 빼고 남은 하나만
    expect(e.phone().map((x) => x.tag)).toEqual(['ans-c']);
  });

  it('화면만 켜 두고 자리를 비운 것은 확인이 아니고, 보고 있는 것으로도 치지 않는다', async () => {
    const e = setup();
    await e.n.send(info('a'));
    e.n.presence('mac-app', 'team:a', { idleMs: 3 * MIN, active: true });
    expect(e.n.hold.list()).toHaveLength(1);
    e.s.mac = { idleMs: 3 * MIN, locked: false };
    await e.n.send(info('a'));
    expect(e.phone()).toHaveLength(1);
    e.n.presence('mac-app', 'team:b', { idleMs: 0, active: true });
    e.s.mac = { idleMs: 0, locked: true };
    await e.n.send(info('b'));
    expect(e.phone()).toHaveLength(2);
  });

  it('총괄 알림은 그 조직의 대화를 열어야 확인', async () => {
    const e = setup();
    await e.n.send({ title: '총괄 답변', body: 'x', url: '/?org=o-1#po', tag: 'po-o-1', scope: 'po' });
    e.n.presence('mac-app', 'po', { idleMs: 0, active: true, org: 'o-2' });
    expect(e.n.hold.list()).toHaveLength(1);
    e.n.presence('mac-app', 'po', { idleMs: 0, active: true, org: 'o-1' });
    expect(e.n.hold.list()).toHaveLength(0);
  });

  it('기다리는 중 잠그거나 자리를 비우면 바로', async () => {
    for (const mac of [{ idleMs: 0, locked: true }, { idleMs: 2 * MIN, locked: false }, null]) {
      const e = setup();
      vi.mocked(webpush.sendNotification).mockClear();
      await e.n.send(info('a'));
      await e.later(20 * SEC);
      expect(e.phone()).toHaveLength(0);
      e.s.mac = mac;
      await e.later(5 * SEC);
      expect(e.phone()).toHaveLength(1);
      offs.splice(0).forEach((f) => f());
    }
  });

  it('맥 알림을 띄울 수 없으면 미루지 않는다: 앱·구독 없음은 바로, 떴다는 답이 없으면 10초 뒤', async () => {
    const a = setup({ app: false });
    await a.n.send(info('a'));
    expect(a.phone()).toHaveLength(1);
    vi.mocked(webpush.sendNotification).mockClear();
    const b = setup({ ack: false });
    await b.n.send(info('a'));
    await b.later(9 * SEC);
    expect(b.phone()).toHaveLength(0);
    await b.later(1 * SEC);
    expect(b.phone()).toHaveLength(1);
  });

  it('여러 건은 하나로 묶고 답·승인이 필요한 것을 앞에 · 모두 확인하면 휴대폰에서 지운다', async () => {
    const e = setup();
    await e.n.send(info('a')); await e.n.send(ask('q')); await e.n.send(info('b'));
    await e.later(3 * MIN);
    const [p, ...rest] = e.phone();
    expect(rest).toHaveLength(0);
    expect(p!.title).toBe('Hivelane · 확인 안 한 알림 3건');
    expect(p!.body.split('\n')[0]).toContain('사람 확인 필요');
    expect(p!.url).toBe('/#team-q');
    for (const v of ['team:a', 'team:q']) e.n.presence('mac-app', v, { idleMs: 0, active: true });
    expect(e.n.hold.drops()).toEqual([]);
    expect(e.n.presence('mac-app', 'team:b', { idleMs: 0, active: true })).toEqual(['hl-held']);
    // 다음 푸시가 지울 목록을 싣고 간다
    e.s.mac = null;
    await e.n.send(info('c'));
    expect(e.phone()[1]!.drop).toEqual(['hl-held']);
  });

  it('같은 일의 되풀이 알림은 하나로, 기다린 시간은 처음부터 센다', async () => {
    const e = setup();
    await e.n.send(info('a'));
    e.s.now += 2 * MIN;
    await e.n.send({ ...info('a'), title: 'a 다시 알림' });
    await e.later(1 * MIN);
    expect(e.phone().map((p) => p.title)).toEqual(['Hivelane · a 다시 알림']);
  });

  it('재시작해도 예약이 남고 두 번 가지 않는다', async () => {
    const e = setup();
    await e.n.send(info('a'));
    const next = e.make();
    e.s.now += 3 * MIN;
    await Promise.all([next.tick(), next.tick()]);
    await next.tick();
    expect(e.phone()).toHaveLength(1);
    expect(e.make().hold.list()).toHaveLength(0);
  });

  it('끄면 예전처럼 늘 둘 다 바로 · 미뤄 둔 것도 바로 · 시험 알림은 늘 바로', async () => {
    const e = setup();
    await e.n.send(info('a'));
    e.store.saveSettings({ phoneHold: false });
    await e.later(5 * SEC);
    expect(e.phone()).toHaveLength(1);
    await e.n.send(info('b'));
    e.n.presence('phone-1', null, { phone: true, idleMs: 0, active: true });
    await e.n.send(info('c'));
    expect(e.mac).toHaveLength(3);
    expect(e.phone()).toHaveLength(3);
    e.store.saveSettings({ phoneHold: true });
    e.n.presence('phone-1', null, { phone: true, active: false });
    await e.n.send({ title: '알림 시험', body: 'x', now: true });
    expect(e.phone()).toHaveLength(4);
  });

  it('맥 상태 읽기: 유휴 시간과 잠금만 · 못 읽으면 null', async () => {
    expect(parseMac('"HIDIdleTime" = 129767500', '"IOConsoleLocked" = No')).toEqual({ idleMs: 129.7675, locked: false });
    expect(parseMac('"HIDIdleTime" = 1000000', '"IOConsoleLocked" = Yes')?.locked).toBe(true);
    expect(parseMac('', '"IOConsoleLocked" = No')).toBeNull();
    if (process.platform === 'darwin') expect((await readMac())?.idleMs).toBeGreaterThanOrEqual(0);
  });
});
