import { st } from '../i18n.ts';
import { withTeamNames } from '../../shared/teamRefs.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as webpush from 'web-push';
import { bus } from '../bus.ts';
import { logger } from '../log.ts';
import type { Store } from '../store.ts';
import { readMac, type MacState, type ReadMac } from './activity.ts';
import { PhoneHold, usingMac, type Seen } from './hold.ts';

const log = logger('notify');

/** scope: 이 알림이 속한 대화('team:<id>' | 'po'). 누군가 그 대화를 화면에 띄워 보고 있으면 알리지 않는다. */
export interface Notice { title: string; body: string; url?: string; level?: 'info' | 'warn' | 'crit' | 'good'; tag?: string; scope?: string; /** 미루지 않고 모든 기기에(알림 시험 · 슈퍼 권한 켜짐) */ now?: boolean; /** 이 기기(푸시 주소)에는 보내지 않는다(누른 그 기기) */ except?: string }
/** 화면이 알려 주는 것: 어떤 기기에서 무엇을 보고 있고, 마지막으로 만진 지 얼마나 됐나 */
export interface Presence { phone?: boolean; idleMs?: number; org?: string | null; hash?: string | null; active?: boolean }

export interface Notifier { send(n: Notice): Promise<void>; vapidPublicKey(): string | null; presence?(device: string, view: string | null, p?: Presence): string[]; seen?(s: Seen): void; shownOnMac?(id: string): void; desktopOnline?(delta: 1 | -1): void; sendTo?(endpoint: string, n: Notice): Promise<{ ok: boolean; status?: number; error?: string }> }

/** 마크다운 → 슬랙 mrkdwn: **굵게** → *굵게*, 제목 # → 굵게, 표는 그대로. */
export function toSlack(md: string): string {
  return md.replace(/\*\*([^*\n]+)\*\*/g, '*$1*').replace(/^#{1,4}\s+(.+)$/gm, '*$1*').replace(/!\[([^\]]*)\]\(\/api\/uploads\/[^)]+\)/g, `[${st('이미지')} $1]`);
}

const onMac = (device: string): boolean => /^Macintosh\b/i.test(device);
/** 맥 앱이 켜져 있으면 같은 맥의 브라우저 웹 푸시는 건너뛴다(앱이 맥 알림을 띄우므로 겹치고, 크롬 알림엔 127.0.0.1 주소가 붙는다). */
export function skipForDesktop(device: string, desktopClients: number): boolean {
  return desktopClients > 0 && onMac(device);
}

/** 슬랙 웹훅 + 웹 푸시. 둘 다 실패해도 호출자를 막지 않는다. */
export class AppNotifier implements Notifier {
  private vapid: { publicKey: string; privateKey: string } | null = null;

  readonly hold: PhoneHold;
  private timer: NodeJS.Timeout | null = null;
  private now: () => number;
  private read: ReadMac;
  constructor(private store: Store, home: string, o: { now?: () => number; read?: ReadMac } = {}) {
    this.now = o.now ?? Date.now;
    this.read = o.read ?? readMac;
    this.hold = new PhoneHold(store, { now: this.now, read: this.read, phoneActive: (m, t) => this.phoneActive(m, t), send: (n, id) => this.push(n, id, 'phone'), stale: (n) => this.stale(n) });
    const file = join(home, 'vapid.json');
    try {
      if (existsSync(file)) this.vapid = JSON.parse(readFileSync(file, 'utf8'));
      else { this.vapid = webpush.generateVAPIDKeys(); writeFileSync(file, JSON.stringify(this.vapid), { mode: 0o600 }); }
    } catch (e) { log.warn('VAPID 키 준비 실패, 웹 푸시 꺼짐', e); this.vapid = null; }
  }

  vapidPublicKey(): string | null { return this.vapid?.publicKey ?? null; }

  /** 지금 연결된 맥 앱 화면 수(SSE 연결로 센다) */
  private desktopClients = 0;
  desktopOnline(delta: 1 | -1): void { this.desktopClients = Math.max(0, this.desktopClients + delta); }

  /**
   * VAPID 연락처(sub). 애플 푸시(web.push.apple.com)는 localhost 같은 가짜 주소면 403 BadJwtToken 으로 거절한다.
   * → 주인 계정 메일(mailto:) · 원격 주소(https://…ts.net) · 저장소 주소 순으로 실제 주소를 쓴다.
   */
  private vapidDetails(): { subject: string; publicKey: string; privateKey: string } {
    const pub = this.store.getKv<string | null>('public_url', null);
    const owner = this.store.getSettings().ownerLogin;
    const subject = owner && /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(owner) ? `mailto:${owner}` : pub && /^https:\/\//.test(pub) ? pub : 'https://github.com/webjihong/hivelane';
    return { subject, publicKey: this.vapid!.publicKey, privateKey: this.vapid!.privateKey };
  }

  /** 슬랙 「열기」 링크: 원격(Tailscale) 주소가 있으면 그것, 없으면 로컬 */
  private baseUrl(): string { return process.env.HIVELANE_PUBLIC_URL ?? this.store.getKv<string | null>('public_url', null) ?? `http://127.0.0.1:${process.env.HIVELANE_PORT ?? 4310}`; }

  /** 기기별로 지금 화면에 띄운 대화(45초 안에 알린 것만 유효) */
  private views = new Map<string, { view: string; at: number; touched: number; phone: boolean }>();
  private phones = new Map<string, { touched: number; at: number }>();
  /** 돌려주는 값: 휴대폰에서 지울 알림(이미 확인한 것) */
  presence(device: string, view: string | null, p: Presence = {}): string[] {
    const now = this.now();
    const touched = now - (p.idleMs ?? 0);
    if (view) this.views.set(device, { view, at: now, touched, phone: !!p.phone }); else this.views.delete(device);
    const active = p.active ?? !!view;
    if (p.phone && active) this.phones.set(device, { touched, at: now }); else this.phones.delete(device);
    // 화면만 켜 두고 자리를 비웠으면 본 것이 아니다
    if (active && now - touched < this.awayMs() && (view || p.hash)) this.hold.confirm({ view, org: p.org, hash: p.hash });
    return this.hold.drops();
  }
  seen(s: Seen): void { this.hold.confirm(s); }
  shownOnMac(id: string): void { this.hold.shown(id); }
  private awayMs(): number { return this.store.getSettings().phoneAwayMin * 60_000; }
  /** 휴대폰에서 Hivelane 을 쓰는 중: 화면이 떠 있고, 자리 비움 기준 안에 만졌고, 맥보다 나중에 만졌다 */
  private phoneActive(mac: MacState | null, now: number): boolean {
    const away = this.awayMs();
    return [...this.phones.values()].some((v) => now - v.at < 45_000 && now - v.touched < away && (!mac || mac.locked || now - v.touched < mac.idleMs));
  }
  /** 이미 답한 질문의 알림 */
  private stale(n: Notice): boolean { const id = /^ask-(.+)$/.exec(n.tag ?? '')?.[1]; const t = id ? this.store.getTeam(id) : undefined; return !!t && !t.question; }
  /** 미뤄 둔 것을 몇 초마다 본다 */
  start(): void { this.timer ??= setInterval(() => void this.tick(), 5_000); this.timer.unref(); }
  async tick(): Promise<number> { const s = this.store.getSettings(); return this.hold.tick(s.phoneAwayMin, s.phoneHold).catch((e) => { log.warn('미룬 알림 처리 실패', e); return 0; }); }
  /** 그 대화를 보고 있나. 미루기를 켰으면 화면만 켜 두고 자리를 비운 것은 치지 않는다(맥 상태를 모르면 화면을 만진 때로만 본다) */
  viewing(scope: string, mac: MacState | null = null): boolean {
    const now = this.now();
    const s = this.store.getSettings();
    return [...this.views.values()].some((v) => v.view === scope && now - v.at < 45_000 && (!s.phoneHold || (now - v.touched < this.awayMs() && (v.phone || !mac?.locked))));
  }

  async send(n0: Notice): Promise<void> {
    // 알림 글의 팀 id 는 「이름(id)」로(알림은 칩을 못 그린다)
    let names: Record<string, string> = {};
    try { names = this.store.teamNames(); } catch { /* DB 없음 */ }
    const look = (id: string) => (names[id] ? { name: names[id]! } : undefined);
    const n: Notice = { ...n0, title: withTeamNames(n0.title, look), body: withTeamNames(n0.body, look) };
    // 조직이 여러 개면 팀 알림 제목에 조직 이름 · 누르면 그 조직으로
    try {
      const teamId = n.scope?.startsWith('team:') ? n.scope.slice(5) : null;
      if (teamId && this.store.listOrgs().length > 1) {
        const org = this.store.getOrg(this.store.orgOfTeam(teamId));
        if (org) { n.title = `[${org.name}] ${n.title}`; if (n.url?.startsWith('/') && !n.url.includes('org=')) n.url = `/?org=${org.id}${n.url.replace(/^\/\??/, n.url.includes('?') ? '&' : '')}`; }
      }
    } catch { /* 조직 표 없음 */ }
    const mac = await this.read().catch(() => null);
    if (n.scope && this.viewing(n.scope, mac)) { log.info(`알림 생략(보고 있는 대화) · ${n.title}`); return; }
    const id = randomUUID().slice(0, 12);
    const s = this.store.getSettings();
    const toMac = () => bus.emitEvent({ type: 'notice', notice: { id, title: n.title, body: n.body, url: n.url, level: n.level, tag: n.tag } });
    if (!s.phoneHold || n.now) { toMac(); await Promise.allSettled([this.slack(n), this.push(n, id, 'mac'), this.hold.direct(id, n)]); return; }
    // 휴대폰에서 쓰는 중이면 맥에는 띄우지 않는다(휴대폰이 알림을 받을 수 있을 때만)
    if (this.phoneActive(mac, this.now()) && this.store.pushSubs().some((x) => !onMac(x.device))) { await Promise.allSettled([this.slack(n), this.hold.direct(id, n)]); return; }
    // 맥에 띄울 길이 있고(맥 앱 연결 또는 맥 브라우저 구독) PC 를 쓰는 중일 때만 미룬다. 정말 떴는지는 답(ack)으로 확인한다
    const wait = usingMac(mac, s.phoneAwayMin) && (this.desktopClients > 0 || this.store.pushSubs().some((x) => onMac(x.device)));
    if (wait) this.hold.add(id, n, s.phoneWaitMin);
    toMac();
    await Promise.allSettled([this.slack(n), this.push(n, id, 'mac'), ...(wait ? [] : [this.hold.direct(id, n)])]);
  }

  private async slack(n: Notice): Promise<void> {
    const url = this.store.getSettings().slackWebhook;
    if (!url) return;
    const icon = { info: '🐝', warn: '🟠', crit: '🔴', good: '🟢' }[n.level ?? 'info'];
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: `${icon} *${n.title}*\n${toSlack(n.body)}${n.url ? `\n<${/^https?:/.test(n.url) ? n.url : this.baseUrl() + n.url}|${st('열기')}>` : ''}` }), signal: AbortSignal.timeout(8000) });
      if (!r.ok) log.warn(`슬랙 전송 실패 ${r.status}`);
    } catch (e) { log.warn('슬랙 전송 실패', e); }
  }

  /** 한 기기에만 보내고 푸시 서비스 응답을 그대로 돌려준다(점검용). */
  async sendTo(endpoint: string, n: Notice): Promise<{ ok: boolean; status?: number; error?: string }> {
    if (!this.vapid) return { ok: false, error: st('VAPID 키 없음') };
    const s = this.store.pushSubs().find((x) => x.endpoint === endpoint);
    if (!s) return { ok: false, error: st('서버에 이 기기 구독이 없습니다') };
    try {
      const r = await webpush.sendNotification({ endpoint: s.endpoint, keys: JSON.parse(s.keys) }, JSON.stringify({ title: `Hivelane · ${n.title}`, body: n.body, url: n.url ?? '/', tag: n.tag, level: n.level ?? 'info' }), { TTL: 600, urgency: 'high', vapidDetails: this.vapidDetails() });
      log.info(`푸시 점검 보냄 · ${s.device} · ${r.statusCode}`);
      return { ok: true, status: r.statusCode };
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      const body = (e as { body?: string }).body || String(e);
      log.warn(`푸시 점검 실패 · ${s.device} · ${status ?? '-'} · ${String(body).slice(0, 200)}`);
      if (status === 404 || status === 410) this.store.removePushSub(s.endpoint);
      return { ok: false, status, error: body };
    }
  }

  private async push(n: Notice, id: string, to: 'mac' | 'phone'): Promise<void> {
    if (!this.vapid) return;
    const payload = JSON.stringify({ title: `Hivelane · ${n.title}`, body: n.body.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1'), url: n.url ?? '/', tag: n.tag, level: n.level ?? 'info', id, ...(to === 'phone' ? { drop: this.hold.drops() } : {}) });
    for (const s of this.store.pushSubs()) {
      if (onMac(s.device) !== (to === 'mac') || s.endpoint === n.except) continue;
      if (skipForDesktop(s.device, this.desktopClients)) { log.info(`푸시 생략(맥 앱이 맥 알림으로 띄움) · ${s.device} · ${n.title}`); continue; }
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: JSON.parse(s.keys) }, payload, { TTL: 86_400, urgency: 'high', vapidDetails: this.vapidDetails() });
        log.info(`푸시 보냄 · ${s.device} · ${n.title}`);
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) this.store.removePushSub(s.endpoint);
        else log.warn(`웹 푸시 실패 · ${s.device} · ${code ?? '-'} · ${String((e as { body?: string }).body ?? e).slice(0, 200)}`);
      }
    }
  }
}

export class NullNotifier implements Notifier {
  sent: Notice[] = [];
  async send(n: Notice): Promise<void> { this.sent.push(n); }
  vapidPublicKey(): string | null { return null; }
}
