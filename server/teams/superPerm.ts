/**
 * 「슈퍼 권한」(조직 옵션, 기본 끔 · 맥에서만 켬 · 기한 1시간/오늘/7일/계속, 지나면 자동으로 꺼짐).
 * 켜면 **돈이 오가는 일만 빼고** 팀·총괄의 권한 요청을 묻지 않고 허용한다(기존 하드 차단 포함).
 *   돈: 결제·구매·구독·송금·환불 실행·결제 수단/유료 플랜 변경·광고비 집행, 결제 계열 외부 연결 도구, 브라우저 결제·구매 버튼 → 늘 사람.
 *   (AI 토큰 사용은 돈 행동으로 보지 않는다)
 * 안전 하위 옵션(기본 켬, 끌 수 있음):
 *   safeSecrets — 비밀값·토큰을 밖으로 보내는 명령·도구 호출은 막는다
 *   safeDestructive — 강제·삭제 push, 보호 브랜치 push, 되돌리기 어려운 삭제(rm -rf 루트·홈, DB drop/truncate)는 막는다
 * 우선순위: 슈퍼 권한 > 총괄 판단 > 사람. 자동 허용은 모두 감사 기록(permit_log, decision 'super')과 팀 채널에 남긴다.
 */
import { bus } from '../bus.ts';
import type { Store } from '../store.ts';
import { nowIso, truncate } from '../util.ts';
import { redact } from '../mcp/index.ts';

export type SuperDuration = '1h' | 'today' | '7d' | 'forever';
export interface SuperState {
  on: boolean; until: string | null; safeSecrets: boolean; safeDestructive: boolean; by: string; at: string;
  /** 운영 서버(SSH) 터미널 실행(terminal_run)도 자동 — 기본 끔(매번 허락) */ autoProdTerminal?: boolean;
  /** 만료 15분 전 알림(기본 켬) */ warnSoon?: boolean;
  /** 이번 기한에 임박 알림을 보냄(until 값) */ warned?: string | null;
  /** 만료로 꺼짐 → 엔진이 사람 알림을 아직 안 보냄 */ expiredNotice?: boolean;
}
const KEY = (org: string) => `super:${org}`;

/** 지금 켜진 슈퍼 권한(없거나 기한이 지났으면 null · 지났으면 이때 끈다) */
export function superOf(store: Store, orgId: string | null | undefined, now = Date.now()): SuperState | null {
  const org = orgId ?? 'o-default';
  const s = store.getKv<SuperState | null>(KEY(org), null);
  if (!s?.on) return null;
  if (s.until && Date.parse(s.until) <= now) {
    store.setKv(KEY(org), { ...s, on: false, expiredNotice: true });
    logSuper(store, org, null, 'super_expired', '기한이 지나 슈퍼 권한이 자동으로 꺼짐', 'off');
    // 조용히 꺼져 팀이 멈추지 않게: 총괄 사건(사용자에게 알리고 다시 켤지 묻는다) — 알림은 엔진이 보낸다(expireSupers)
    store.addPoEvent('super_expired', null, { until: s.until, permits: !!store.getOrg(org)?.po_permits }, org);
    bus.changed('org');
    return null;
  }
  return s;
}

/**
 * 「총괄이 권한 요청 판단」이 지금 켜져 있는가 — 조직 설정(po_permits) 또는 슈퍼 권한이 켜져 있는 동안.
 * 슈퍼 권한이 자동 허용하지 못한 것(돈 등) 중 총괄이 판단할 수 있는 것은 총괄에게, 비밀값·운영·되돌리기 어려운 일은 사람에게(하드 차단 판정).
 * 조직 설정 값은 바꾸지 않는다 → 슈퍼 권한이 꺼지거나 만료되면 원래 값으로 돌아간다.
 */
export function poPermitsOn(store: Store, orgId: string | null | undefined): boolean {
  return !!store.getOrg(orgId ?? 'o-default')?.po_permits || !!superOf(store, orgId);
}

/** 만료 임박 알림(기본 15분 전 · 조직별 끌 수 있음 SuperState.warnSoon=false) — 한 번만 */
export const SUPER_WARN_MS = 15 * 60_000;
export function superView(store: Store, orgId: string): SuperState | null { return superOf(store, orgId); }

export function untilFor(d: SuperDuration, now = new Date()): string | null {
  if (d === 'forever') return null;
  if (d === '1h') return new Date(now.getTime() + 3600_000).toISOString();
  if (d === '7d') return new Date(now.getTime() + 7 * 86400_000).toISOString();
  const end = new Date(now); end.setHours(23, 59, 59, 999); return end.toISOString();
}

export function setSuper(store: Store, orgId: string, p: { on: boolean; duration?: SuperDuration; safeSecrets?: boolean; safeDestructive?: boolean; autoProdTerminal?: boolean; warnSoon?: boolean; by: string }): SuperState {
  const cur = store.getKv<SuperState | null>(KEY(orgId), null);
  const next: SuperState = {
    on: p.on,
    until: p.on ? (p.duration ? untilFor(p.duration) : cur?.on ? cur.until : untilFor('1h')) : null,
    safeSecrets: p.safeSecrets ?? cur?.safeSecrets ?? true,
    safeDestructive: p.safeDestructive ?? cur?.safeDestructive ?? true,
    autoProdTerminal: p.autoProdTerminal ?? cur?.autoProdTerminal ?? false,
    warnSoon: p.warnSoon ?? cur?.warnSoon ?? true,
    warned: cur?.warned ?? null,
    by: p.by, at: nowIso(),
  };
  store.setKv(KEY(orgId), next);
  logSuper(store, orgId, null, p.on ? 'super_on' : 'super_off', p.on ? `슈퍼 권한 켬(기한 ${next.until ?? '계속'} · 비밀값 외부 전송 차단 ${next.safeSecrets ? '켬' : '끔'} · 강제 push·영구 삭제 차단 ${next.safeDestructive ? '켬' : '끔'} · 운영 서버 터미널 실행 자동 ${next.autoProdTerminal ? '켬' : '끔'})` : '슈퍼 권한 끔', p.on ? 'on' : 'off', p.by);
  bus.changed('org');
  return next;
}

/**
 * 엔진 주기: 기한 지난 것 끄기(총괄 사건) · 곧 끝나는 것 한 번 알림 → 사람 알림 보낼 목록을 돌려준다
 */
export function expireSupers(store: Store, now = Date.now()): { orgId: string; kind: 'expired' | 'soon'; until: string }[] {
  const out: { orgId: string; kind: 'expired' | 'soon'; until: string }[] = [];
  for (const o of store.listOrgs()) {
    const s = superOf(store, o.id, now);
    // 만료(누가 먼저 superOf 를 불렀든) → 사람 알림 한 번
    const after = store.getKv<SuperState | null>(KEY(o.id), null);
    if (after && !after.on && after.expiredNotice) { store.setKv(KEY(o.id), { ...after, expiredNotice: false }); out.push({ orgId: o.id, kind: 'expired', until: after.until ?? '' }); continue; }
    if (s?.until && s.warnSoon !== false && s.warned !== s.until && Date.parse(s.until) - now <= SUPER_WARN_MS) {
      store.setKv(KEY(o.id), { ...s, warned: s.until });
      store.addPoEvent('super_soon', null, { until: s.until, minutes: Math.max(1, Math.round((Date.parse(s.until) - now) / 60_000)) }, o.id);
      out.push({ orgId: o.id, kind: 'soon', until: s.until });
    }
  }
  return out;
}

/* ---------- 판정 ---------- */
/** 돈이 오가는 명령(늘 사람) */
const MONEY = /(stripe|paypal|toss\s*payments?|payment|결제|purchase|구매|buy\b|checkout|subscri(be|ption)|구독|송금|이체|wire\s+transfer|payout|refund|환불|billing|invoice|charge\b|과금|요금제|유료\s*플랜|plan\s+(upgrade|change)|upgrade\s+plan|광고비|ad\s*spend|ads?\s+budget|campaign[^|;&]*budget|입찰가|bid\s+amount)/i;
export const isMoneyText = (s: string): boolean => MONEY.test(s);
/** 결제 계열 외부 연결 도구 */
export function isMoneyTool(service: string, tool: string, input: unknown): boolean {
  if (service === 'stripe') return !/^(get|list|search|retrieve|fetch)/i.test(tool);
  // 읽기가 아닌 도구에 돈 이야기가 실려 있으면(예: 결제 시나리오 만들기·실행) 돈 행동으로 본다
  return MONEY.test(tool) || (!/^(get|list|search|read|fetch|find|query|view|describe|retrieve)/i.test(tool) && MONEY.test(JSON.stringify(input ?? '').slice(0, 2000)));
}
/** 브라우저 행동 종류(click:결제 등)가 돈 행동인가 */
/** 단추 글자로만 쓰는 말(명령·주소에는 흔해서 넓은 판정에는 넣지 않는다) */
const MONEY_BUTTON = /\bpay\b|주문 ?(하기|확정)|place (an |your )?order|order now|충전|후원|donate|입금|출금|withdraw/i;
export const isMoneyButton = (text: string): boolean => MONEY.test(text) || MONEY_BUTTON.test(text);
export const isMoneyBrowser = (kind: string, input: unknown): boolean => MONEY.test(kind) || (kind.startsWith('click') && MONEY_BUTTON.test(kind)) || (/^click|submit|enter/.test(kind) && MONEY.test(JSON.stringify(input ?? '').slice(0, 1000)));

/** 비밀값을 밖으로 보내는 명령(네트워크로 보내는 것 + 비밀값 출처) */
const SENDER = /(\bcurl\b|\bwget\b|\bnc\b|\bncat\b|\bscp\b|\brsync\b|\bsftp\b|\bftp\b|\bhttpie\b|\bhttp\s+(post|put)\b|\bgh\s+(gist\s+create|api\b[^|;&]*-[fF])|\baws\s+s3\s+cp\b|\bmail\b|\bsendmail\b)/i;
const SECRET_SRC = /(security\s+find-|gh\s+auth\s+token|\.env\b|\.ssh\/|id_rsa|id_ed25519|keychain|\$\{?[A-Z0-9_]*(TOKEN|SECRET|PASSWORD|API_?KEY|PRIVATE_KEY)\b|aws_secret_access_key|credentials)/i;
export const isSecretExfil = (cmd: string): boolean => SENDER.test(cmd) && SECRET_SRC.test(cmd);

/** 슈퍼 권한일 때도 막는 명령 패턴(안전 하위 옵션) — runner 의 막을 명령으로 쓴다 */
export function superBlocked(s: SuperState, protectedBranches: string[]): string[] {
  const out: string[] = [];
  if (s.safeDestructive) {
    const GIT = '\\bgit\\b(\\s+(-C|-c)\\s+\\S+|\\s+--?[\\w-]+(=\\S+)?)*\\s+';
    const prot = protectedBranches.filter(Boolean).map((b) => b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') || 'prod|main|master';
    out.push(
      `${GIT}push\\b[^|;&]*(\\s(-f|-d)\\b|--force|--delete|--mirror|\\s\\+\\S)`,
      `${GIT}push\\b[^|;&]*[\\s:](refs/heads/)?(${prot})(\\s|$|[;&|])`,
      '\\brm\\s+-[a-zA-Z]*[rR][a-zA-Z]*\\s+(/|~|\\$HOME)(\\s|$|/\\s)',
      '\\b(drop\\s+(database|schema|table)|truncate\\s+table)\\b',
      'db:prod\\b[^|;&]*(drop|reset|truncate|wipe)',
    );
  }
  if (s.safeSecrets) out.push(`(${SENDER.source})[^\\n]*(${SECRET_SRC.source})`, `(${SECRET_SRC.source})[^\\n]*(${SENDER.source})`);
  return out;
}
/** 슈퍼 권한일 때 사람 승인 1회를 거치는 명령(돈) */
export const SUPER_APPROVAL = [MONEY.source];

/** 감사 기록(permit_log, decision 'super' 등) + 팀 채널 한 줄 */
export function logSuper(store: Store, orgId: string, teamId: string | null, kind: string, subject: string, decision = 'super', by = '슈퍼 권한'): void {
  store.db.prepare('INSERT INTO permit_log (org_id, team_id, kind, subject, decision, by, reason, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
    .run(orgId, teamId ?? '-', kind, truncate(redact(subject), 500), decision, by, decision === 'super' ? '슈퍼 권한으로 자동 허용' : '', nowIso());
  if (teamId && decision === 'super') store.addMessage({ team_id: teamId, from_label: '슈퍼 권한', to_label: 'PM', kind: 'approval', body: `슈퍼 권한으로 자동 허용 · ${truncate(redact(subject), 300)}` });
}
