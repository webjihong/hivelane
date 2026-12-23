/** 「나눌 수 있는 일은 나눠서 동시에」 정책의 모양과 파일 겹침 규칙(서버·화면 공용) */

export interface SplitCfg {
  /** 끔(기본)이면 정책이 없던 때와 똑같이 동작한다 */
  on: boolean;
  /** 한 번에 나눌 수 있는 최대 갈래 */
  maxWays: number;
}
export const DEFAULT_SPLIT: SplitCfg = { on: false, maxWays: 3 };
export const SPLIT_WAYS_MIN = 2;
export const SPLIT_WAYS_MAX = 5;

export interface SplitLane { name: string; files: string[] }
/** 나눔 판단(제안 카드·팀 화면·실측에 남는다). none = 나누지 않음 · members = 한 팀 안에서 개발 여러 명 · teams = 팀 여러 개 */
export interface SplitView {
  mode: 'none' | 'members' | 'teams';
  ways: number;
  reason: string;
  /** 이 팀이 고칠 파일·폴더(예상) */
  files?: string[];
  lanes?: SplitLane[];
  /** 여러 갈래가 함께 쓰는 파일 — PM 만 고친다 */
  shared?: string[];
  /** 함께 나눈 팀들의 묶음 id */
  group?: string | null;
  /** 막지는 않지만 알아야 할 겹침·자원 */
  warn?: string | null;
}

const clean = (p: string) => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
/** 「server/po/**」·「server/po/」·「server/po」 → 비교할 앞부분. 저장소 전체를 뜻하면 '' */
export function pathStem(p: string): string {
  let s = clean(p);
  const star = s.search(/[*?{[]/);
  if (star >= 0) s = s.slice(0, s.lastIndexOf('/', star) + 1);
  s = s.replace(/\/+$/, '');
  return s === '.' ? '' : s;
}
/** 두 경로(파일·폴더·*)가 같은 파일을 가리킬 수 있나 */
export function pathsOverlap(a: string, b: string): boolean {
  const [x, y] = [pathStem(a).toLowerCase(), pathStem(b).toLowerCase()]; // 맥은 대소문자를 가리지 않는다
  return x === '' || y === '' || x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/** 자주 겹치는 공용 파일의 종류. migration·lock 은 파일 이름이 달라도 번호·순서·내용이 얽혀 동시에 고치지 않는다 */
export type HotKind = 'migration' | 'lock' | 'locale' | 'types';
export const HOT_LABEL: Record<HotKind, string> = { migration: 'DB 마이그레이션', lock: '패키지·잠금 파일', locale: '번역 파일', types: '공용 타입' };
export function hotKind(path: string): HotKind | null {
  const p = clean(path).toLowerCase();
  if (/(^|\/)(migrations?|migrate|alembic)(\/|$)|(^|\/)schema\.(ts|js|prisma|sql|rb)$|\.prisma$/.test(p)) return 'migration';
  if (/(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|composer\.(json|lock)|gemfile(\.lock)?|poetry\.lock|pyproject\.toml|cargo\.(toml|lock)|go\.(mod|sum))$/.test(p)) return 'lock';
  if (/(^|\/)(locales?|i18n|lang|translations?|messages)(\/|$|\.)/.test(p)) return 'locale';
  if (/(^|\/)(types?|typings)(\/|\.[jt]s$)|\.d\.ts$|(^|\/)(api-?version|constants|enums)\.[jt]s$/.test(p)) return 'types';
  return null;
}
const exclusive = (p: string) => { const k = hotKind(p); return k === 'migration' || k === 'lock' ? k : null; };

/** 두 묶음에서 겹치는 것(글 목록) — 경로가 겹치거나, 함께 고치면 안 되는 종류를 둘 다 고친다 */
export function overlapOf(a: Iterable<string>, b: Iterable<string>): string[] {
  const bs = [...b];
  const kinds = new Set(bs.map(exclusive).filter(Boolean));
  const out = new Set<string>();
  for (const x of a) {
    const hit = bs.find((y) => pathsOverlap(x, y));
    // 더 구체적인 쪽을 보여 준다
    if (hit !== undefined) out.add(pathStem(hit).length > pathStem(x).length ? hit : x);
    else { const k = exclusive(x); if (k && kinds.has(k)) out.add(`${x}(${HOT_LABEL[k]})`); }
  }
  return [...out];
}
