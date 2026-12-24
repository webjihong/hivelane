/**
 * 휴대폰 알림 미루기 — PC 를 쓰는 중이면 맥에만 알리고, 정한 시간 안에 확인하지 않은 것만 휴대폰으로 보낸다.
 * 보내는 쪽으로 기운다: 맥 상태를 모르거나, 맥에 정말 떴다는 답(ack)이 없거나, 자리를 비우면 기다리지 않는다.
 * 예약은 DB(kv)에 두어 재시작해도 남고, 지운 다음 보내므로 두 번 가지 않는다.
 */
import { st } from '../i18n.ts';
import type { Store } from '../store.ts';
import type { MacState } from './activity.ts';
import type { Notice } from './index.ts';

export interface HeldNotice { id: string; notice: Notice; at: number; due: number; /** 맥에 정말 떴음 */ shown: boolean }
type Part = Pick<HeldNotice, 'id' | 'notice'>;
/** 휴대폰에 이미 간 알림(확인하면 지울 것) */
interface SentNotice { tag: string; at: number; parts: Part[] }
/** 무엇을 확인했나: 대화(view) · 알림 하나(id) · 화면 주소(hash) */
export interface Seen { view?: string | null; org?: string | null; id?: string; hash?: string | null }

const HELD = 'notify:held', SENT = 'notify:sent', DROP = 'notify:drop';
export const BUNDLE_TAG = 'hl-held';
/** 이 시간 안에 맥에 떴다는 답이 없으면 맥 알림이 안 되는 것으로 보고 휴대폰으로 보낸다 */
export const ACK_MS = 10_000;
const DAY = 86_400_000;

const hashOf = (n: Notice): string => (n.url?.includes('#') ? n.url.slice(n.url.indexOf('#')) : '');
const orgOf = (n: Notice): string | null => new RegExp('[?&]org=([^&#]+)').exec(n.url ?? '')?.[1] ?? null;
/** 그 대화를 열었으면 이 알림을 본 것인가. 총괄 대화는 조직이 같아야 한다 */
export function covers(n: Notice, id: string, s: Seen): boolean {
  if (s.id) return s.id === id;
  const hash = hashOf(n);
  if (s.view?.startsWith('team:')) return n.scope === s.view || hash.split('/')[0] === `#team-${s.view.slice(5)}`;
  if (s.view === 'po') return (n.scope === 'po' || hash === '#po') && !hash.startsWith('#team-') && (!s.org || !orgOf(n) || orgOf(n) === s.org);
  return !!s.hash && s.hash.startsWith('#settings') && hash === s.hash;
}
/** 급한 순서: 답·승인이 필요한 것 → 실패·장애 → 주의 → 나머지 */
function rank(n: Notice): number {
  if (n.level === 'crit') return /^(ask|mcp|browser|term)-/.test(n.tag ?? '') ? 0 : 1;
  return n.level === 'warn' ? 2 : 3;
}

/** PC 를 쓰는 중인가. 모르면 아니라고 본다 */
export const usingMac = (m: MacState | null, awayMin: number): boolean => !!m && !m.locked && m.idleMs < awayMin * 60_000;

/** 여러 건을 하나로: 급한 것부터 다섯 줄 */
export function bundle(list: Notice[]): Notice {
  const l = [...list].reverse().sort((a, b) => rank(a) - rank(b));
  const top = l[0]!;
  const more = l.length > 5 ? `\n${st('외 {n}건', { n: l.length - 5 })}` : '';
  return { title: st('확인 안 한 알림 {n}건', { n: l.length }), body: l.slice(0, 5).map((n) => `· ${n.title} — ${n.body.replace(/\s+/g, ' ').slice(0, 70)}`).join('\n') + more, url: top.url, level: top.level, tag: BUNDLE_TAG };
}

export class PhoneHold {
  constructor(private store: Store, private o: {
    now: () => number;
    read: () => Promise<MacState | null>;
    /** 휴대폰을 지금 쓰는 중인가 */ phoneActive: (mac: MacState | null, now: number) => boolean;
    send: (n: Notice, id: string) => void | Promise<void>;
    /** 이미 끝난 일인가(답한 질문 등) */ stale?: (n: Notice) => boolean;
  }) {}

  list(): HeldNotice[] { return this.store.getKv<HeldNotice[]>(HELD, []); }
  private save(l: HeldNotice[]): void { this.store.setKv(HELD, l); }

  add(id: string, notice: Notice, waitMin: number): void {
    const now = this.o.now();
    const l = this.list();
    // 같은 일의 새 알림은 앞의 것을 바꾼다. 기다린 시간은 처음부터 센다(되풀이 알림이 계속 미루지 못하게)
    const old = notice.tag ? l.find((h) => h.notice.tag === notice.tag) : undefined;
    this.save([...l.filter((h) => h !== old), { id, notice, at: now, due: Math.min(old?.due ?? Infinity, now + waitMin * 60_000), shown: false }]);
  }
  shown(id: string): void { const l = this.list(); if (l.some((h) => h.id === id && !h.shown)) this.save(l.map((h) => (h.id === id ? { ...h, shown: true } : h))); }

  /** 확인함: 예약을 지우고, 휴대폰에 이미 간 것은 지울 목록에 넣는다 */
  confirm(s: Seen): void {
    const l = this.list();
    const left = l.filter((h) => !covers(h.notice, h.id, s));
    if (left.length !== l.length) this.save(left);
    const sent = this.store.getKv<SentNotice[]>(SENT, []);
    const next = sent.map((x) => ({ ...x, parts: x.parts.filter((p) => !covers(p.notice, p.id, s)) }));
    if (!next.some((x, i) => x.parts.length !== sent[i]!.parts.length)) return;
    this.store.setKv(SENT, next.filter((x) => x.parts.length));
    const gone = next.filter((x) => !x.parts.length).map((x) => x.tag);
    if (gone.length) this.store.setKv(DROP, [...new Set([...this.drops(), ...gone])].slice(-50));
  }
  /** 휴대폰에서 지울 알림(tag). 다음 푸시가 오거나 휴대폰에서 화면을 열 때 지운다 */
  drops(): string[] { return this.store.getKv<string[]>(DROP, []); }

  /** 휴대폰으로 보낸다 */
  private async out(parts: Part[]): Promise<void> {
    const now = this.o.now();
    const n = parts.length === 1 ? parts[0]!.notice : bundle(parts.map((p) => p.notice));
    if (n.tag) {
      const kept = this.store.getKv<SentNotice[]>(SENT, []).filter((x) => x.tag !== n.tag && now - x.at < DAY);
      this.store.setKv(SENT, [...kept, { tag: n.tag, at: now, parts: parts.map(({ id, notice }) => ({ id, notice })) }].slice(-50));
      if (this.drops().includes(n.tag)) this.store.setKv(DROP, this.drops().filter((t) => t !== n.tag));
    }
    await this.o.send(n, parts.map((p) => p.id).join(','));
  }
  /** 미루지 않고 바로. 같은 일로 미뤄 둔 것이 있으면 그것을 대신한다 */
  async direct(id: string, notice: Notice): Promise<void> {
    if (notice.tag) {
      const l = this.list();
      const left = l.filter((h) => h.notice.tag !== notice.tag);
      if (left.length !== l.length) this.save(left);
    }
    await this.out([{ id, notice }]);
  }

  /** 몇 초마다: 자리를 비웠거나 · 휴대폰을 쓰거나 · 맥에 못 떴거나 · 시간이 됐으면 보낸다. 보낸 건수 */
  async tick(awayMin: number, on: boolean): Promise<number> {
    if (!this.list().length) return 0;
    const mac = await this.o.read().catch(() => null);
    const now = this.o.now();
    let l = this.list();
    const live = l.filter((h) => !this.o.stale?.(h.notice));
    if (live.length !== l.length) { l = live; this.save(l); }
    // 시간이 된 것이 있으면 나머지도 함께 한 번에(몇십 초 사이로 여러 번 울리지 않게)
    const all = !on || !usingMac(mac, awayMin) || this.o.phoneActive(mac, now) || l.some((h) => now >= h.due);
    const go = all ? l : l.filter((h) => !h.shown && now - h.at >= ACK_MS);
    if (!go.length) return 0;
    // 먼저 지우고 보낸다(중간에 꺼져도 두 번 가지 않게)
    this.save(l.filter((h) => !go.includes(h)));
    await this.out(go);
    return go.length;
  }
}
