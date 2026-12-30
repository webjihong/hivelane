/**
 * 역할 조립의 순수 규칙(서버·화면 공통) — 조립 · 안전 규칙 · 위험 영역 · 구성 이름표.
 * 서버는 server/teams/roles.ts 가 역할 목록(DB)을 넣어 부르고, 화면은 제안 카드에서 역할을 더하거나 뺄 때 같은 규칙으로 경고·막는다.
 */
import type { MemberPick, RoleDef, TemplateRole, ToolPreset } from './types.ts';

/** 권한 순서(높을수록 넓음). pm 은 지휘 전용 */
const RANK: Record<ToolPreset, number> = { pm: 0, read: 1, verify: 2, write: 3 };

/** 역할 키의 바탕(dev2 → dev) */
export const baseKey = (k: string) => k.replace(/\d+$/, '');
/** 팀 역할이 어느 목록 역할에서 왔나 */
export const roleOf = (r: TemplateRole) => r.role ?? baseKey(r.key);

const RISK: { area: string; re: RegExp }[] = [
  { area: '운영', re: /운영\s*(DB|디비|서버|환경|데이터|배포)|프로덕션|\bprod(uction)?\s*(db|database|server|서버|deploy|배포|환경|data)|\bdb:prod\b|\bprod:sync\b/i },
  { area: '결제', re: /결제\s*(처리|승인|취소|테이블|금액|연동|모듈|로직|키)|환불|정산|PG\s*사|\bpayment\s*(gateway|processing|capture|refund|table)|\bbilling\b|\brefund|\bstripe\b|toss\s*payments?|\bchargeback/i },
  { area: 'DB 마이그레이션', re: /마이그레이션|\bmigrations?\b|스키마\s*(변경|수정)|ALTER\s+TABLE|DROP\s+(TABLE|COLUMN|INDEX)|\bDDL\b|prisma\s+migrate/i },
  { area: '인프라', re: /인프라|terraform|kubernetes|\bk8s\b|\bhelm\b|cloudformation|\biam\s*(정책|policy|role)|로드\s*밸런서|load\s*balancer|\bDNS\b|\.github\/workflows|CI\/CD/i },
  { area: '보안', re: /보안|취약점|\bsecurity\b|vulnerab|인증\s*(로직|방식|우회|흐름)|권한\s*(체계|우회|상승|검사)|암호화|\bencrypt|비밀\s*값|\bsecrets?\s*(관리|rotation|키)|\bXSS\b|\bCSRF\b|SQL\s*injection/i },
];

/** 지시·지시서·변경 경로에서 찾은 위험 영역(없으면 빈 배열) */
export function riskAreas(text: string): string[] {
  return RISK.filter((x) => x.re.test(text)).map((x) => x.area);
}

function find(catalog: RoleDef[], keyOrName: string): RoleDef | null {
  const k = keyOrName.trim();
  return catalog.find((r) => r.key === k) ?? catalog.find((r) => r.name === k) ?? catalog.find((r) => r.key === k.toLowerCase()) ?? null;
}
function nextKey(roles: TemplateRole[], base: string): string {
  if (!roles.some((r) => r.key === base)) return base;
  for (let i = 2; ; i++) if (!roles.some((r) => r.key === `${base}${i}`)) return `${base}${i}`;
}

export type Assembled = { roles: TemplateRole[] } | { error: string };

/**
 * [{role, count, note}] → 팀 역할. 권한·모델·실행 방식·기본 프롬프트는 역할 목록 값 그대로(note 는 프롬프트 덧붙임일 뿐 권한을 바꾸지 못함).
 * 한 명이면 PM 없이 그 역할이 바로 일한다(키 pm · 권한 상한 cap = 그 역할 수준).
 */
export function assembleFrom(catalog: RoleDef[], picks: MemberPick[]): Assembled {
  if (!picks.length) return { error: '구성이 비었다. 역할을 하나 이상 고른다.' };
  const out: TemplateRole[] = [];
  let pm = 0;
  for (const p of picks) {
    const def = find(catalog, p.role);
    if (!def) return { error: `역할 「${p.role}」 이 역할 목록에 없다(쓸 수 있는 역할: ${catalog.map((r) => r.key).join(', ')}).` };
    const n = Math.floor(p.count ?? 1);
    if (n < 1 || n > 5) return { error: `역할 「${def.name}」 의 수는 1~5 명이다.` };
    if (def.key === 'pm') { pm += n; if (pm > 1) return { error: 'PM 은 한 명만 둘 수 있다.' }; }
    for (let i = 0; i < n; i++) {
      const same = out.filter((r) => r.role === def.key).length;
      out.push({
        key: def.key === 'pm' ? 'pm' : nextKey(out, def.key), name: same ? `${def.name} ${same + 1}` : def.name, model: def.model, mode: def.key === 'pm' ? 'session' : def.mode, tools: def.tools, role: def.key,
        ...(def.prompt ? { prompt: def.prompt } : {}), ...(p.note?.trim() ? { note: p.note.trim().slice(0, 2000) } : {}),
      });
    }
  }
  if (out.length === 1 && out[0]!.role !== 'pm') {
    const only = out[0]!;
    return { roles: [{ ...only, key: 'pm', mode: 'session', tools: 'pm', cap: only.tools }] };
  }
  if (!pm && out.length > 1) return { error: 'PM 없는 팀은 1명일 때만 된다. 2명 이상이면 PM 을 넣어라.' };
  out.sort((a, b) => (a.key === 'pm' ? -1 : b.key === 'pm' ? 1 : 0));
  return { roles: out };
}

/** 팀원 수 상한으로 정할 수 있는 최대값 — 독립 세션 하나가 메모리 약 0.3~0.4GB, 동시 팀 3개 × 12명이면 약 14GB(32GB 맥의 절반 아래) */
export const MEMBER_LIMIT_MAX = 12;
export const MEMBER_LIMIT_DEFAULT = 5;

/** 팀 역할 → 고른 구성(덧붙임이 다르면 따로) — 구성을 바꾸는 화면·총괄에게 지금 구성을 보여 줄 때 */
export function picksExact(roles: TemplateRole[]): MemberPick[] {
  const out: MemberPick[] = [];
  for (const r of roles) {
    const cur = out.find((x) => x.role === roleOf(r) && (x.note ?? '') === (r.note ?? ''));
    if (cur) cur.count = (cur.count ?? 1) + 1;
    else out.push({ role: roleOf(r), count: 1, ...(r.note ? { note: r.note } : {}) });
  }
  return out;
}

export interface MemberPlan { roles: TemplateRole[]; added: TemplateRole[]; removed: TemplateRole[]; kept: TemplateRole[]; /** 남지만 덧붙임·역할이 바뀐 팀원의 키 */ changed: string[] }

/**
 * 만든 팀의 구성 바꾸기: picks = 바꾼 뒤의 전체 구성. 남는 팀원은 키·모델·계정·프롬프트를 그대로 두어 세션이 이어지게 한다.
 * - 같은 역할이면 덧붙임이 같은 팀원부터 짝짓고, 남은 자리는 앞에서부터. note 를 생략하면 지금 덧붙임 유지, 빈 글이면 지움
 * - PM(키 pm)은 늘 같은 팀원이다: 여러 명 ↔ 1인으로 바뀌어도 그 세션이 이어 맡는다
 */
export function planMembers(catalog: RoleDef[], cur: TemplateRole[], picks: MemberPick[]): MemberPlan | { error: string } {
  const slots: { role: string; note: string | undefined; fresh: TemplateRole | null }[] = [];
  const pool = cur.filter((r) => r.key !== 'pm');
  for (const p of picks) {
    const def = find(catalog, p.role);
    const own = def ? null : cur.find((r) => roleOf(r) === p.role.trim() || r.name === p.role.trim());
    if (!def && !own) return { error: `역할 「${p.role}」 이 역할 목록에 없다(쓸 수 있는 역할: ${catalog.map((r) => r.key).join(', ')}).` };
    const n = Math.floor(p.count ?? 1);
    if (n < 1 || n > 5) return { error: `역할 「${def?.name ?? p.role}」 의 수는 1~5 명이다. 뺄 역할은 목록에서 지운다.` };
    const role = def?.key ?? roleOf(own!);
    for (let i = 0; i < n; i++) slots.push({ role, note: p.note === undefined ? undefined : p.note.trim().slice(0, 2000), fresh: def ? { key: role, name: def.name, model: def.model, mode: def.mode, tools: def.tools, role, ...(def.prompt ? { prompt: def.prompt } : {}) } : null });
  }
  if (!slots.length) return { error: '구성이 비었다. 역할을 하나 이상 고른다.' };
  const pms = slots.filter((s) => s.role === 'pm');
  if (pms.length > 1) return { error: 'PM 은 한 명만 둘 수 있다.' };
  if (!pms.length && slots.length > 1) return { error: 'PM 없는 팀은 1명일 때만 된다. 2명 이상이면 PM 을 넣어라.' };

  const pm0 = cur.find((r) => r.key === 'pm');
  const withNote = (r: TemplateRole, note: string | undefined): TemplateRole => { if (note === undefined) return r; const { note: _old, ...rest } = r; return note ? { ...rest, note } : rest; };
  const changed: string[] = [];
  const lead = slots.length === 1 ? slots[0]! : pms[0]!;
  // 1인 구성이면 그 역할이 PM 자리(키 pm)에서 바로 일한다(권한 상한 cap = 그 역할 수준)
  let pm: TemplateRole;
  if (pm0 && roleOf(pm0) === lead.role) pm = withNote(pm0, lead.note);
  else {
    const src = lead.fresh ?? (() => { const { note: _n, ...r } = cur.find((x) => roleOf(x) === lead.role)!; return r; })();
    pm = withNote({ ...src, key: 'pm', mode: 'session', tools: 'pm', ...(lead.role === 'pm' ? {} : { cap: src.cap ?? src.tools }), model: pm0?.model ?? src.model, ...(pm0?.account ? { account: pm0.account } : {}) }, lead.note);
  }
  if (pm0 && (roleOf(pm0) !== roleOf(pm) || (pm0.note ?? '') !== (pm.note ?? ''))) changed.push('pm');

  const rest = slots.length === 1 ? [] : slots.filter((s) => s.role !== 'pm');
  const match = new Map<number, TemplateRole>();
  const take = (ok: (r: TemplateRole, i: number) => boolean) => rest.forEach((s, i) => {
    if (match.has(i)) return;
    const k = pool.findIndex((r) => roleOf(r) === s.role && ok(r, i));
    if (k >= 0) match.set(i, pool.splice(k, 1)[0]!);
  });
  take((r, i) => rest[i]!.note !== undefined && (r.note ?? '') === rest[i]!.note);
  take(() => true);
  const kept = [...match.values()];
  const out: TemplateRole[] = [];
  const added: TemplateRole[] = [];
  for (const [i, s] of rest.entries()) {
    const old = match.get(i);
    if (old) { const r = withNote(old, s.note); if ((r.note ?? '') !== (old.note ?? '')) changed.push(r.key); out.push(r); continue; }
    if (!s.fresh) return { error: `역할 「${s.role}」 은 역할 목록에 없어 더 늘릴 수 없다.` };
    const key = nextKey([pm, ...kept, ...out], s.role);
    const no = Number(/\d+$/.exec(key)?.[0] ?? 1);
    const r = withNote({ ...s.fresh, key, name: no > 1 ? `${s.fresh.name} ${no}` : s.fresh.name }, s.note);
    out.push(r); added.push(r);
  }
  return { roles: [pm, ...out], added, removed: pool, kept: [pm, ...out.filter((r) => !added.includes(r))], changed };
}

/** 바뀌는 것이 있나 */
export const planChanges = (p: MemberPlan) => p.added.length > 0 || p.removed.length > 0 || p.changed.length > 0;

/** 팀 역할 → 고른 구성(역할별 수 · 첫 덧붙임) — 카드에서 더하기·빼기 후 다시 조립할 때 */
export function picksOf(roles: TemplateRole[]): MemberPick[] {
  const by = new Map<string, MemberPick>();
  for (const r of roles) {
    const k = roleOf(r);
    const cur = by.get(k);
    if (cur) cur.count = (cur.count ?? 1) + 1;
    else by.set(k, { role: k, count: 1, ...(r.note ? { note: r.note } : {}) });
  }
  return [...by.values()];
}

/**
 * 안전 규칙 — 어기면 이유, 지키면 null.
 * - 팀원 수 상한(PM 포함) · PM 없는 팀은 1명일 때만
 * - 조립한 역할(role 표시)은 역할 목록의 권한 수준을 넘을 수 없음
 * - 위험 영역 일(standing 아님)에는 검증 역할 필수
 */
export function checkRoles(catalog: RoleDef[], roles: TemplateRole[], o: { risk: string[]; max: number; standing?: boolean }): string | null {
  if (roles.length > o.max) return `팀원 수 상한(${o.max}명, PM 포함)을 넘는다(${roles.length}명). 역할을 줄이거나, 사용자가 맥에서 설정 › 팀 템플릿 › 역할 아래 「팀원 수 상한」을 ${roles.length}명 이상으로 바꾼다(지금 ${o.max}명 · 최대 ${MEMBER_LIMIT_MAX}명).`;
  const solo = !roles.some((r) => r.key !== 'pm');
  if (!solo && !roles.some((r) => r.key === 'pm')) return 'PM 없는 팀은 1명일 때만 된다.';
  for (const r of roles) {
    if (!r.role) continue; // 사용자가 맥에서 만든 템플릿의 역할은 그대로 존중
    const def = catalog.find((d) => d.key === r.role);
    if (!def) continue;
    const level: ToolPreset = r.key === 'pm' && solo ? (r.cap ?? 'write') : r.tools;
    const cap: ToolPreset = def.key === 'pm' ? (solo ? 'write' : 'pm') : def.tools;
    if (level !== cap && RANK[level] > RANK[cap]) return `「${r.name}」 의 권한(${level})이 역할 목록의 「${def.name}」 수준(${cap})을 넘는다. 권한은 역할에 정해진 수준까지만 쓸 수 있다.`;
  }
  if (!o.standing && o.risk.length && !roles.some((r) => isVerify(catalog, r))) {
    const v = catalog.filter((d) => d.verify).map((d) => d.name).join('·');
    return `위험 영역(${o.risk.join('·')}) 일에는 검증 역할(${v}) 중 하나가 필요하다.`;
  }
  return null;
}

/** 검증 역할인가(역할 목록의 verify 표시 · 목록에 없으면 verify 권한 수준이면 검증) */
export function isVerify(catalog: RoleDef[], r: TemplateRole): boolean {
  const def = catalog.find((d) => d.key === roleOf(r));
  return def ? def.verify : (r.cap ?? r.tools) === 'verify';
}

/** 구성 이름표(실측 묶음용): 「1인(개발)」 · 「1인」 · 「PM+개발+QA」 · 「PM+개발×2」 */
export function compositionLabel(roles: TemplateRole[]): string {
  if (!roles.some((r) => r.key !== 'pm')) { const r = roles[0]; return r?.role && r.role !== 'pm' ? `1인(${r.name})` : '1인'; }
  const order: string[] = [];
  const counts = new Map<string, { n: number; name: string }>();
  for (const r of roles) {
    const k = roleOf(r);
    const c = counts.get(k);
    if (c) c.n++; else { counts.set(k, { n: 1, name: r.name.replace(/\s*\d+$/, '') }); order.push(k); }
  }
  return order.map((k) => { const c = counts.get(k)!; return `${c.name}${c.n > 1 ? `×${c.n}` : ''}`; }).join('+');
}

/* ---------- 작업 종류(사용자 기준) ---------- */
/**
 * ui = UI 수정 · simple = 단순 기능 수정 · modify = 이미 만든 기능 수정 · major = 만든 기능의 대폭 수정 · new = 새 기능.
 * 모두 1인으로 시작한다. major·new 는 구현을 마친 뒤 독립 검토를 한 번 받는다. 위험 영역만 처음부터 여러 명(검증 역할 필수).
 */
export type WorkType = 'ui' | 'simple' | 'modify' | 'major' | 'new';
export const WORK_TYPES: WorkType[] = ['ui', 'simple', 'modify', 'major', 'new'];
export const WORK_TYPE_LABEL: Record<WorkType, string> = { ui: 'UI 수정', simple: '단순 기능 수정', modify: '기존 기능 수정', major: '기존 기능 대폭 수정', new: '새 기능' };
/** 큰 일(대폭 수정·새 기능) — 독립 검토를 한 번 받고, 겹치지 않는 갈래가 있으면 한 팀 안에서 나눌 수 있다 */
export const bigWork = (w: WorkType | null | undefined) => w === 'major' || w === 'new';

/**
 * 작업 종류의 기본 구성: 1인. 위험 영역이면 종류와 무관하게 PM+개발+QA(검증 역할 필수 · 1인 금지).
 * ui 는 화면 손질이 크면(레이아웃·스타일 전반·새 화면 구성) 디자인 1명, 아니면 개발 1명.
 */
export function defaultPicks(w: WorkType | null | undefined, o: { risk?: string[]; uiHeavy?: boolean } = {}): MemberPick[] {
  if (o.risk?.length) return [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }];
  return [{ role: w === 'ui' && o.uiHeavy ? 'design' : 'dev' }];
}

/** 구성 이유로 볼 수 있는 가장 짧은 길이(「필요함」 같은 말은 이유가 아니다) */
export const REASON_MIN = 10;
/** 기본보다 큰 구성인가 — 크면 무엇이 다른지와 기본 구성(이유가 있어야 한다), 아니면 null */
export function overDefault(w: WorkType | null | undefined, roles: TemplateRole[], risk: string[] = []): string | null {
  const base = defaultPicks(w, { risk });
  if (roles.length <= base.length) return null;
  const what = risk.length ? `위험 영역(${risk.join('·')}) 일` : w ? `「${WORK_TYPE_LABEL[w]}」` : '이 일';
  return `${what}의 기본 구성은 ${risk.length ? 'PM+개발+QA' : `1인(개발)${bigWork(w) ? ' + 끝에 독립 검토 1회' : ''}`} 인데 ${roles.length}명(${compositionLabel(roles)})으로 냈다`;
}

/** 이 팀이 끝에 독립 검토를 한 번 받아야 하나: 큰 일이고, 고치는 팀이고, 검증 역할이 따로 없을 때 */
export function wantsReview(catalog: RoleDef[], w: WorkType | null | undefined, roles: TemplateRole[]): boolean {
  if (!bigWork(w) || roles.some((r) => isVerify(catalog, r))) return false;
  const solo = !roles.some((r) => r.key !== 'pm');
  return solo ? (roles[0]?.cap ?? 'write') === 'write' : roles.some((r) => r.key !== 'pm' && r.tools === 'write');
}
