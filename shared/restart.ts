/** 서버 재시작(맥·휴대폰 공통) — 서버와 화면이 같이 쓰는 모양 */

/** 누가 눌렀나. auto = 새 버전이 깔려 서버가 스스로 */
export interface RestartBy { from: 'mac' | 'remote' | 'auto'; device: string | null; login: string | null }

export interface RestartResult {
  sha?: string | null; version?: string; upMs?: number;
  /** 되돌린 까닭: crash(되풀이해 꺼짐) · timeout(응답 없음) · unhealthy(응답이 온전하지 않음) · silent · not-ready · guardian(감시자를 못 띄움) */
  why?: string;
  /** 새 서버가 남긴 마지막 오류 한 줄 */
  error?: string | null;
  triedSha?: string | null;
  /** DB 를 이 시각의 백업으로 되돌림(그 뒤 기록은 없음) · 되돌리지 못함 */
  dbFrom?: string; dbFailed?: boolean;
}

/** 재시작하면 끊기는 것. wait = 「쉬는 틈」이 끝나기를 기다리는 것 */
export interface RestartBusy { kind: 'team' | 'lead' | 'background' | 'script' | 'terminal' | 'login' | 'browser'; name: string; note: string; wait: boolean }

export type CheckLevel = 'ok' | 'warn' | 'bad';
export interface RestartCheckItem { key: 'launch' | 'kept' | 'limit' | 'disk' | 'target' | 'web' | 'trial' | 'db'; level: CheckLevel; title: string; text: string }
export interface RestartCheck {
  state: 'running' | 'ok' | 'bad';
  at: string;
  /** 지금 하는 점검(running 일 때) */
  step: string | null;
  items: RestartCheckItem[];
  changes: { commits: { sha: string; title: string }[]; more: number; notes: string | null };
  /** 새로 적용될 DB 구조 변경 이름 */
  db: string[];
}

export interface RestartVersion { version: string; sha: string | null }
export interface RestartOpView {
  id: string; phase: string; mode: 'idle' | 'now' | 'auto'; by: RestartBy; at: string; finishedAt: string | null;
  from: RestartVersion; to: RestartVersion; result: RestartResult | null;
}

/** 스냅샷에 싣는 것(띠·진행 표시) */
export interface RestartBrief {
  supported: boolean;
  /** 못 쓰는 까닭 */
  why: string | null;
  running: RestartVersion;
  target: RestartVersion;
  /** 받아 둔 새 코드가 있다(재시작하면 적용) */
  stale: boolean;
  /** 되돌린 뒤 보관한 판으로 도는 중 */
  onFallback: boolean;
  plan: { at: string; by: RestartBy; hold: boolean; holdUntil: string | null; busy: RestartBusy[]; checking: boolean } | null;
  /** 진행 중인 재시작 */
  op: RestartOpView | null;
  last: RestartOpView | null;
}

/** GET /api/restart */
export interface RestartView extends RestartBrief {
  busy: RestartBusy[];
  check: RestartCheck | null;
  history: RestartOpView[];
}
