import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AppConfig } from '../config.ts';
import { run } from '../util.ts';
import { loadPatchRules, ruleReason } from './patchRules.ts';

const git = (cwd: string, args: string[], timeoutMs = 120_000) => run('git', ['-C', cwd, ...args], { timeoutMs });

export function archiveDir(cfg: AppConfig): string { return join(cfg.home, 'archive'); }

const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
const safe = (s: string) => s.replace(/[^\w.-]+/g, '_').slice(0, 80);

/**
 * 지우기 직전 worktree 의 변경을 패치로 남긴다: 기준 커밋(없으면 HEAD) 대비 커밋한 것 + 커밋 안 한 것 + 새 파일(무시 목록 제외).
 * 변경이 없으면 null. 결과 파일은 `git apply` 로 되살릴 수 있다.
 */
export async function saveWorktreePatch(cfg: AppConfig, wt: string, base: string | null, key: string): Promise<{ path: string; files: number; excluded: number } | null> {
  if (!existsSync(wt)) return null;
  await git(wt, ['add', '-A', '-N', '--', '.']); // 새 파일도 diff 에 보이게(지울 폴더라 index 를 건드려도 된다)
  const dir = archiveDir(cfg);
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `${safe(key)}-${stamp()}.patch`);
  // 바이너리·데이터 폴더·큰 파일은 패치에 넣지 않고 「제외 목록(경로·크기·이유)」만 남긴다(설정 › 백업의 기준)
  const excluded = await excludedFiles(cfg, wt, base ?? 'HEAD');
  const specs = excludeSpecs(excluded);
  const r = await git(wt, ['diff', '--binary', '-M', `--output=${out}`, base ?? 'HEAD', '--', '.', ...specs]);
  if (excluded.length) writeFileSync(`${out}.excluded.json`, JSON.stringify(excluded, null, 1));
  if (r.code !== 0 || !existsSync(out) || statSync(out).size === 0) return excluded.length ? { path: out, files: 0, excluded: excluded.length } : null;
  const files = countDiffs(out);
  return { path: out, files, excluded: excluded.length };
}

export interface ExcludedFile { path: string; size: number | null; reason: string }

/** 바뀐 파일 중 패치에서 뺄 것: 바이너리 · 규칙(폴더·확장자) · 크기 초과 */
export async function excludedFiles(cfg: AppConfig, wt: string, base: string): Promise<ExcludedFile[]> {
  const rules = loadPatchRules(cfg.home);
  const r = await git(wt, ['diff', '--numstat', '-z', base]);
  if (r.code !== 0) return [];
  const out: ExcludedFile[] = [];
  for (const rec of r.stdout.split('\0')) {
    const m = rec.match(/^(-|\d+)\t(-|\d+)\t(.+)$/s);
    if (!m) continue;
    const path = m[3]!;
    let size: number | null = null;
    try { size = statSync(join(wt, path)).size; } catch { /* 지운 파일 */ }
    const why = m[1] === '-' && m[2] === '-' ? 'binary' : ruleReason(path, rules) ?? (size != null && size > rules.maxFileMB * 1024 * 1024 ? `size>${rules.maxFileMB}MB` : null);
    if (why) out.push({ path, size, reason: ruleReason(path, rules) ?? why });
  }
  return out;
}

/** 제외 목록 → git pathspec(폴더·확장자는 묶어서, 나머지는 파일마다 — 명령 길이가 넘치지 않게) */
export function excludeSpecs(ex: ExcludedFile[]): string[] {
  const specs = new Set<string>();
  for (const e of ex) {
    if (e.reason.startsWith('dir:')) specs.add(`:(exclude,glob)**/${e.reason.slice(4)}/**`);
    else if (e.reason.startsWith('ext:')) specs.add(`:(exclude,glob)**/*.${e.reason.slice(4)}`);
    else specs.add(`:(exclude,literal)${e.path}`);
  }
  return [...specs];
}

/** 패치 안 파일 수(큰 파일도 조금씩 읽어 센다) */
function countDiffs(path: string): number {
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(1 << 20);
  let n = 0; let tail = '';
  try {
    for (let pos = 0; ; ) {
      const k = readSync(fd, buf, 0, buf.length, pos);
      if (k <= 0) break;
      pos += k;
      const s = tail + buf.subarray(0, k).toString('latin1');
      n += (s.match(/(^|\n)diff --git /g) ?? []).length - (tail.match(/(^|\n)diff --git /g) ?? []).length;
      tail = s.slice(-16);
    }
  } finally { closeSync(fd); }
  return n;
}

/** 패치를 만들 때 뺀 파일 목록(없으면 빈 배열) */
export function readExcluded(path: string): ExcludedFile[] {
  try { return JSON.parse(readFileSync(`${path}.excluded.json`, 'utf8')) as ExcludedFile[]; } catch { return []; }
}

/** 지우기 직전 브랜치의 고유 커밋을 패치(git log -p)로 남긴다. 고유 커밋이 없으면 null */
export async function saveBranchPatch(cfg: AppConfig, root: string, branch: string, base: string): Promise<{ path: string; files: number; sha: string } | null> {
  const sha = (await git(root, ['rev-parse', branch])).stdout.trim();
  const dir = archiveDir(cfg);
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `branch-${safe(branch)}-${stamp()}.patch`);
  const r = await git(root, ['log', '-p', '--binary', `--output=${out}`, `${base}..${branch}`]);
  if (r.code !== 0 || !existsSync(out) || statSync(out).size === 0) return sha ? { path: '', files: 0, sha } : null;
  const files = countDiffs(out);
  return { path: out, files, sha };
}

/** 패치 읽기(경로를 주면 그 파일 부분만) */
export function readPatch(path: string, file?: string, maxBytes = 400_000): string {
  if (!path || !existsSync(path)) return '';
  // 아주 큰 패치(수 GB)도 앞부분만 읽는다(통째로 읽으면 문자열 한도를 넘어 터진다)
  const size = statSync(path).size;
  const want = Math.min(size, file ? 64 * 1024 * 1024 : maxBytes + 1);
  const buf = Buffer.alloc(want);
  const fd = openSync(path, 'r');
  try { readSync(fd, buf, 0, want, 0); } finally { closeSync(fd); }
  let s = buf.toString('utf8');
  if (want < size && file) s += '\n… (패치가 커서 앞 64MB 안에서만 찾았습니다)';
  if (file) s = s.split(/(?=^diff --git )/m).filter((part) => part.startsWith('diff --git ') && (part.includes(` a/${file}\n`) || part.includes(` b/${file}\n`) || part.split('\n')[0]!.endsWith(` b/${file}`))).join('');
  return s.length > maxBytes ? s.slice(0, maxBytes) + '\n… (잘림)' : s;
}

export const patchName = (p: string) => basename(p);
