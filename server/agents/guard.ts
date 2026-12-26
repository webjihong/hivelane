import { serverLang, st } from '../i18n.ts';
import { toolText } from '../../shared/toolNames.ts';
import { stepTitle, type StepNames } from '../../shared/stepTitle.ts';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { matchesAny } from '../util.ts';
import { outsideWrite } from './shellWrite.ts';

export const WRITE_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };

/** 심볼릭 링크를 푼 실제 경로. 아직 없는 파일은 있는 조상까지 풀고 나머지를 붙인다(/var ↔ /private/var). */
export function real(p: string): string {
  let cur = normalize(p);
  const rest: string[] = [];
  for (let i = 0; i < 64; i++) {
    try { return rest.length ? join(realpathSync(cur), ...rest.reverse()) : realpathSync(cur); } catch {
      const parent = dirname(cur);
      if (parent === cur) return normalize(p);
      rest.push(basename(cur));
      cur = parent;
    }
  }
  return normalize(p);
}

function within(root: string, p: string): boolean {
  const rel = relative(real(root), real(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function expand(p: string, cwd: string): string {
  const home = p.replace(/^~(?=$|\/)/, homedir());
  return isAbsolute(home) ? normalize(home) : resolve(cwd, home);
}

/** 쓰기 도구가 고칠 파일의 실제 경로(심볼릭 링크를 푼 것) */
export function writeTarget(tool: string, input: unknown, cwd: string): string | null {
  const raw = (input as Record<string, unknown> | null)?.[WRITE_TOOLS[tool] ?? ''];
  return typeof raw === 'string' && raw ? real(expand(raw, cwd)) : null;
}

/** 쓰기 도구의 대상이 허용 루트 밖이면 거부 사유를 돌려준다. */
export function checkWritePath(tool: string, input: unknown, cwd: string, writableRoots: string[]): string | null {
  const key = WRITE_TOOLS[tool];
  if (!key) return null;
  const raw = (input as Record<string, unknown> | null)?.[key];
  if (typeof raw !== 'string' || !raw) return `${tool}: 대상 경로가 없습니다`;
  const target = expand(raw, cwd);
  if (writableRoots.some((r) => within(r, target))) return null;
  return `작업 디렉토리 밖에는 쓸 수 없습니다: ${target} (허용: ${writableRoots.join(', ')})`;
}

const SAFE_ABS = ['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty', '/dev/fd/', '/tmp/', '/private/tmp/', '/var/folders/', '/private/var/folders/'];
const safe = (p: string): boolean => SAFE_ABS.some((s) => p === s.replace(/\/$/, '') || p.startsWith(s));
/** 써도 되는 곳: 허용 폴더 안, 또는 임시 폴더(링크를 따라가도 임시 폴더일 때만) */
const writable = (roots: string[]) => (p: string): boolean => roots.some((r) => within(r, p)) || (safe(p) && (p.startsWith('/dev/') || safe(real(p))));

export interface BashRules {
  writableRoots: string[];
  /** 승인해도 실행하지 않는 패턴 */
  blocked: string[];
  /** 사람 승인 뒤에만 실행하는 패턴·판정. 없으면 이 세션은 승인을 요청할 수 없다 */
  approval?: { patterns: string[]; judge?(command: string): string | null };
}
/** ok 그대로 실행 · block 승인해도 안 됨 · ask 사람 승인 뒤에만(outside: 폴더 밖 쓰기일 때 무엇을 어디에) */
export type BashVerdict = { do: 'ok' } | { do: 'block'; reason: string } | { do: 'ask'; why: string; reason: string; outside?: string };

/**
 * 셸 명령 판정 — 실행 직전 훅(runner)과 승인 요청(request_approval)이 **같이** 쓴다.
 * 둘이 갈라지면 「승인 없이 실행할 수 있다」고 답해 놓고 실행은 막는 일이 생긴다.
 */
export function judgeBash(command: string, cwd: string, r: BashRules): BashVerdict {
  const hit = matchesAny(command, r.blocked);
  if (hit) return { do: 'block', reason: `이 팀에서는 실행할 수 없는 명령입니다 (막힌 패턴: ${hit}). 승인해도 실행되지 않으니 request_approval 로 묻지 말고, 사람이 직접 실행해야 한다고 명령 전체와 함께 알려라. 커밋·푸시·운영 작업은 사람이 합니다.` };
  const how = r.approval
    ? 'mcp__hivelane__request_approval(command=이 명령 그대로, reason=이유) 로 승인을 요청하고 턴을 끝내라(팀원이면 PM 에게 명령 전체를 알린다). 승인되면 같은 명령을 그대로 다시 실행한다.'
    : '이 세션은 승인을 요청할 수 없으니 명령 전체와 이유를 사용자에게 알려라.';
  const w = outsideWrite(command, cwd, writable(r.writableRoots));
  const pat = r.approval ? matchesAny(command, r.approval.patterns) : null;
  const needs = pat ? `패턴: ${pat}` : r.approval?.judge?.(command) ?? null;
  if (w) {
    const at = `${w.path}(${w.via === '>' ? '리디렉션 >' : w.via} 의 쓰기 대상)`;
    const what = w.why === 'unknown'
      ? `쓰기 대상의 실제 경로를 명령만 보고 알 수 없습니다: ${at}. 작업 디렉토리 안이면 변수 대신 경로를 그대로 적어 다시 실행해라.`
      : `작업 디렉토리 밖 경로에 쓸 수 없습니다: ${at}${w.why === 'unparsed' ? ' — 명령을 끝까지 해석하지 못해 글자로 판정했다. 명령을 나누거나 따옴표를 확인해라' : ''}. 쓸 수 있는 곳: ${r.writableRoots.join(', ')}, /tmp.`;
    return { do: 'ask', why: `작업 폴더 밖 쓰기: ${at}${needs ? ` · ${needs}` : ''}`, outside: at, reason: `${what} 꼭 이대로 실행해야 하면 ${how}` };
  }
  return needs ? { do: 'ask', why: needs, reason: `사람 승인이 필요한 명령입니다(${needs}). ${how}` } : { do: 'ok' };
}

/** Bash 명령이 막을 패턴이거나 허용 루트 밖에 쓰려고 하면 거부 사유. */
export function checkBash(command: string, cwd: string, writableRoots: string[], blocked: string[]): string | null {
  const v = judgeBash(command, cwd, { writableRoots, blocked });
  return v.do === 'ok' ? null : v.reason;
}

export function isHeavy(command: string, heavy: string[]): boolean {
  return matchesAny(command, heavy) !== null;
}

/** 팀·터미널 id → 이름(서버가 시작할 때 넣음 · 없으면 id 그대로) */
let stepNames: StepNames = {};
export function setStepNames(n: StepNames): void { stepNames = n; }

/** 도구 호출을 화면에 보여 줄 한 줄 요약(대상 포함 · shared/stepTitle.ts). 모르면 도구 이름. */
export function describeTool(tool: string, input: unknown): string {
  const lang = serverLang();
  return stepTitle(tool, input, lang, stepNames) ?? toolText(tool, lang);
}
