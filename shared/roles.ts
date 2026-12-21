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
  if (roles.length > o.max) return `팀원 수 상한(${o.max}명, PM 포함)을 넘는다(${roles.length}명). 역할을 줄이거나 설정 › 역할에서 상한을 바꾼다.`;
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
/** ui = UI 수정 · simple = 단순 기능 수정 · modify = 이미 만든 기능 수정 → 1인 / major = 만든 기능의 대폭 수정 · new = 새 기능 → PM+개발+QA */
export type WorkType = 'ui' | 'simple' | 'modify' | 'major' | 'new';
export const WORK_TYPES: WorkType[] = ['ui', 'simple', 'modify', 'major', 'new'];
export const WORK_TYPE_LABEL: Record<WorkType, string> = { ui: 'UI 수정', simple: '단순 기능 수정', modify: '기존 기능 수정', major: '기존 기능 대폭 수정', new: '새 기능' };
/** 이 종류의 기본은 1인인가 */
export const soloWork = (w: WorkType) => w === 'ui' || w === 'simple' || w === 'modify';

/**
 * 작업 종류의 기본 구성. 위험 영역이면 종류와 무관하게 PM+개발+QA(검증 역할 필수 · 1인 금지).
 * ui 는 화면 손질이 크면(레이아웃·스타일 전반·새 화면 구성) 디자인 1명, 아니면 개발 1명.
 */
export function defaultPicks(w: WorkType, o: { risk?: string[]; uiHeavy?: boolean } = {}): MemberPick[] {
  if (o.risk?.length || !soloWork(w)) return [{ role: 'pm' }, { role: 'dev' }, { role: 'qa' }];
  return [{ role: w === 'ui' && o.uiHeavy ? 'design' : 'dev' }];
}

/** 직접 고른 구성이 종류의 기본과 크게 어긋나나(1인 종류인데 여러 명 · 다인 종류인데 1명). 위험 영역으로 다인이 된 것은 어긋남 아님 */
export function typeMismatch(w: WorkType, roles: TemplateRole[], risk: string[] = []): string | null {
  const solo = !roles.some((r) => r.key !== 'pm');
  if (soloWork(w) && !solo && !risk.length) return `「${WORK_TYPE_LABEL[w]}」은 기본이 1인인데 ${roles.length}명으로 구성했다`;
  if (!soloWork(w) && solo) return `「${WORK_TYPE_LABEL[w]}」은 기본이 PM+개발+QA 인데 1명으로 구성했다`;
  return null;
}
