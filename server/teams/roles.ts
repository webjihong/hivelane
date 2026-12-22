/**
 * 역할 조립 — 고정 템플릿 대신 검증된 역할 목록에서 총괄이 일에 맞게 역할을 골라 팀을 만든다.
 * - 역할 목록(role_catalog): 역할마다 권한 수준·모델·실행 방식·기본 프롬프트가 정해져 있다(사용자가 맥에서 추가·편집).
 * - 조립(assemble): [{role, count, note}] → 팀 역할. 한 명이면 PM 없이 1인 팀처럼 바로 일한다(권한은 그 역할 수준까지).
 * - 안전 규칙(checkTeam): 팀원 수 상한 · 위험 영역(운영·결제·DB 마이그레이션·인프라·보안) 일엔 검증 역할 필수 ·
 *   역할에 정해진 권한을 넘을 수 없음 · PM 없는 팀은 1명일 때만. 시스템이 강제한다(총괄 프롬프트가 아니라).
 */
import type { MemberPick, Model, RoleDef, RunMode, TemplateRole, ToolPreset } from '../../shared/types.ts';
import { assembleFrom, baseKey, checkRoles, MEMBER_LIMIT_DEFAULT, MEMBER_LIMIT_MAX, riskAreas, type Assembled } from '../../shared/roles.ts';

export { baseKey, riskAreas };
import type { Store } from '../store.ts';
import { nowIso } from '../util.ts';

export const BUILTIN_ROLES: RoleDef[] = [
  { key: 'pm', name: 'PM', description: '지휘·계획·보고(팀이 2명 이상일 때)', tools: 'pm', model: 'opus', mode: 'session', prompt: '', verify: false, builtin: true },
  { key: 'dev', name: '개발', description: '구현·버그 수정·테스트 작성', tools: 'write', model: 'opus', mode: 'subagent', prompt: '', verify: false, builtin: true },
  { key: 'qa', name: 'QA', description: '완료 기준 대조·테스트·타입 검사(고치지 않음)', tools: 'verify', model: 'sonnet', mode: 'subagent', prompt: '', verify: true, builtin: true },
  { key: 'explore', name: '조사', description: '원인 분석·코드 탐색(쓰기 없음)', tools: 'read', model: 'sonnet', mode: 'subagent', prompt: '', verify: false, builtin: true },
  { key: 'db', name: 'DB 검토', description: '스키마·마이그레이션·쿼리 검토(쓰기 없음)', tools: 'read', model: 'opus', mode: 'subagent', verify: true, builtin: true,
    prompt: '너는 DB 검토 담당이다. 스키마·마이그레이션·쿼리 변경을 읽고 데이터 손실·잠금·되돌리기·인덱스·기존 데이터 호환을 점검한다. 아무것도 고치지 않는다. 위험·확인할 점을 근거(파일:줄)와 함께 보고한다.' },
  { key: 'review', name: '리뷰어', description: '변경 리뷰(정확성·회귀·누락)', tools: 'read', model: 'opus', mode: 'subagent', verify: true, builtin: true,
    prompt: '너는 코드 리뷰 담당이다. 이번 변경(git diff)을 읽고 정확성·회귀·누락된 경우·테스트 공백을 찾는다. 아무것도 고치지 않는다. 지적마다 근거(파일:줄)와 심각도를 붙여 보고한다.' },
  { key: 'security', name: '보안 검토', description: '인증·권한·비밀값·입력 검증 검토', tools: 'read', model: 'opus', mode: 'subagent', verify: true, builtin: true,
    prompt: '너는 보안 검토 담당이다. 이번 변경의 인증·권한·비밀값 처리·입력 검증·주입 위험을 점검한다. 아무것도 고치지 않는다. 위험과 근거(파일:줄)를 보고한다.' },
  { key: 'design', name: '디자인', description: '화면·스타일·문구 다듬기', tools: 'write', model: 'sonnet', mode: 'subagent', verify: false, builtin: true,
    prompt: '너는 화면 디자인 담당이다. 화면 구성·스타일·문구를 기존 디자인 규칙에 맞게 고친다. 로직은 바꾸지 않는다. 끝나면 바꾼 파일과 확인 방법을 보고한다.' },
  { key: 'ops', name: '점검', description: '운영 점검 명령 실행(고치지 않음)', tools: 'verify', model: 'sonnet', mode: 'subagent', prompt: '', verify: true, builtin: true },
];

interface Row { key: string; name: string; description: string; tools: string; model: string; mode: string; prompt: string; verify: number; builtin: number }
const toDef = (r: Row): RoleDef => ({ key: r.key, name: r.name, description: r.description, tools: r.tools as ToolPreset, model: r.model as Model, mode: r.mode as RunMode, prompt: r.prompt, verify: !!r.verify, builtin: !!r.builtin });

export function listRoles(store: Store): RoleDef[] {
  return (store.db.prepare('SELECT * FROM role_catalog ORDER BY builtin DESC, created_at, key').all() as Row[]).map(toDef);
}
export function getRole(store: Store, keyOrName: string): RoleDef | null {
  const k = keyOrName.trim();
  const all = listRoles(store);
  return all.find((r) => r.key === k) ?? all.find((r) => r.name === k) ?? all.find((r) => r.key === k.toLowerCase()) ?? null;
}
export function upsertRole(store: Store, d: Omit<RoleDef, 'builtin'> & { builtin?: boolean }): RoleDef {
  const ts = nowIso();
  store.db.prepare(`INSERT INTO role_catalog (key, name, description, tools, model, mode, prompt, verify, builtin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET name = excluded.name, description = excluded.description, tools = excluded.tools, model = excluded.model, mode = excluded.mode, prompt = excluded.prompt, verify = excluded.verify, updated_at = excluded.updated_at`)
    .run(d.key, d.name, d.description, d.tools, d.model, d.key === 'pm' ? 'session' : d.mode, d.prompt, d.verify ? 1 : 0, d.builtin ? 1 : 0, ts, ts);
  return getRole(store, d.key)!;
}
/** 기본 역할은 지우지 않는다(편집만) */
export function deleteRole(store: Store, key: string): boolean {
  return store.db.prepare('DELETE FROM role_catalog WHERE key = ? AND builtin = 0').run(key).changes > 0;
}


/**
 * 시작 때: 기본 역할을 채우고, 기존 템플릿에만 있던 역할(키)을 역할 목록으로 옮긴다(템플릿은 「추천 구성 프리셋」으로 그대로 둔다).
 */
export function seedRoles(store: Store): void {
  const have = new Set(listRoles(store).map((r) => r.key));
  for (const r of BUILTIN_ROLES) if (!have.has(r.key)) { upsertRole(store, r); have.add(r.key); }
  for (const t of store.listTemplates()) {
    for (const r of t.roles) {
      const k = baseKey(r.key);
      if (have.has(k) || !/^[a-z0-9_-]+$/.test(k)) continue;
      upsertRole(store, { key: k, name: r.name.replace(/\s*\d+$/, ''), description: `「${t.name}」 템플릿에서 옮김`, tools: r.tools, model: r.model, mode: r.mode, prompt: r.prompt ?? '', verify: r.tools === 'verify', builtin: false });
      have.add(k);
    }
  }
}

export const maxMembers = (store: Store) => Math.max(1, Math.min(MEMBER_LIMIT_MAX, store.getSettings().maxTeamMembers ?? MEMBER_LIMIT_DEFAULT));

/** [{role, count, note}] → 팀 역할(역할 목록 기준) */
export function assemble(store: Store, picks: MemberPick[]): Assembled {
  return assembleFrom(listRoles(store), picks);
}

/**
 * 안전 규칙 — 어기면 이유, 지키면 null. text = 제목·지시 원문·지시서(변경 경로 포함).
 * standing 이면 위험 영역 검사는 건너뛴다(직속 팀은 일마다 바뀌어 지시 때 판단).
 */
export function checkTeam(store: Store, roles: TemplateRole[], text: string, opts: { standing?: boolean } = {}): string | null {
  return checkRoles(listRoles(store), roles, { risk: riskAreas(text), max: maxMembers(store), standing: opts.standing });
}

/** 구성별 실측(이 조직 최근 일): 구성 이름표마다 건수·AI 분 중앙값 */
export function compositionStats(store: Store, orgId: string | null, limit = 200): { label: string; n: number; median_min: number }[] {
  const rows = store.db.prepare("SELECT roles, ai_min FROM work_runs WHERE coalesce(org_id, '') = coalesce(?, '') AND roles IS NOT NULL ORDER BY id DESC LIMIT ?").all(orgId, limit) as { roles: string; ai_min: number }[];
  const by = new Map<string, number[]>();
  for (const r of rows) { if (!by.has(r.roles)) by.set(r.roles, []); by.get(r.roles)!.push(r.ai_min); }
  return [...by.entries()].map(([label, xs]) => { const v = [...xs].sort((a, b) => a - b); return { label, n: v.length, median_min: Math.round(v[Math.floor(v.length / 2)]! * 10) / 10 }; })
    .sort((a, b) => b.n - a.n);
}

/** 작업 종류별 실측(1인/다인) — 사용자 기준(ui·simple·modify → 1인 / major·new → 다인)이 맞는지 점검 */
export function workTypeStats(store: Store, orgId: string | null, limit = 300): { work_type: string; solo: boolean; n: number; median_min: number }[] {
  const rows = store.db.prepare("SELECT work_type, roles, ai_min FROM work_runs WHERE coalesce(org_id, '') = coalesce(?, '') AND work_type IS NOT NULL ORDER BY id DESC LIMIT ?").all(orgId, limit) as { work_type: string; roles: string | null; ai_min: number }[];
  const by = new Map<string, number[]>();
  for (const r of rows) { const k = `${r.work_type}|${(r.roles ?? '').startsWith('1인') ? 1 : 0}`; if (!by.has(k)) by.set(k, []); by.get(k)!.push(r.ai_min); }
  const order = ['ui', 'simple', 'modify', 'major', 'new'];
  return [...by.entries()].map(([k, xs]) => { const [w, s1] = k.split('|'); const v = [...xs].sort((a, b) => a - b); return { work_type: w!, solo: s1 === '1', n: v.length, median_min: Math.round(v[Math.floor(v.length / 2)]! * 10) / 10 }; })
    .sort((a, b) => order.indexOf(a.work_type) - order.indexOf(b.work_type) || Number(b.solo) - Number(a.solo));
}
