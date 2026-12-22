/**
 * 이미지 생성(팀 도구 image_generate) — 이 맥의 Codex CLI(ChatGPT 구독 로그인)로 그린다. API 키는 쓰지 않는다.
 * codex exec 를 비대화형·읽기 전용 sandbox 로 돌리고, ~/.codex/generated_images/<세션>/ 에 생긴 파일을 팀 worktree 의 out_dir 로 복사한다.
 * 안전장치: out_dir·참조 이미지는 팀 worktree 안만 · 호출당 장수 상한 · 하루 장수 상한 · 시간 제한 · 동시에 하나(줄 세움).
 * 기록: image_gen_log 표(팀·프롬프트·결과·시간·성공 여부) → 팀 화면 · 설정에서 사용량.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, closeSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ImageGenConfig, ImageGenRecord, ImageGenView } from '../shared/types.ts';
import { logger } from './log.ts';
import { binPath } from './binaries.ts';
import type { Store } from './store.ts';

const log = logger('imagegen');

export const IMAGE_SIZES = ['auto', '1024x1024', '1024x1536', '1536x1024'] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

export const DEFAULT_IMAGE_CONFIG: ImageGenConfig = {
  enabled: false, codexPath: null, dailyLimit: 30, perCallMax: 4, timeoutSec: 300, scope: 'all', projectIds: [], teamIds: [],
};

export interface ImageRequest {
  prompt: string;
  out_dir: string;
  filename?: string;
  size?: ImageSize;
  n?: number;
  background?: 'transparent' | 'opaque';
  reference_images?: string[];
}

export interface ImageCaller { teamId: string; projectId: string | null; worktree: string | null; by: string }

export interface ImageFile { path: string; width: number | null; height: number | null; alpha: boolean | null; bytes: number }
export interface ImageResult { ok: boolean; files: ImageFile[]; ms: number; error: string | null; warnings: string[] }

/** codex 위치: 설정 → PATH 의 흔한 곳 → ChatGPT 앱 안 */
export function findCodex(exists: (p: string) => boolean = existsSync): string | null {
  return ['/opt/homebrew/bin/codex', '/usr/local/bin/codex', join(homedir(), '.local/bin/codex'), '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', '/Applications/Codex.app/Contents/Resources/codex'].find((p) => exists(p)) ?? null;
}

/** 팀 worktree 안의 상대 경로만 받는다(절대 경로·.. 로 나가기·심볼릭 링크로 나가기 거부) */
export function insideRoot(root: string, rel: string, what: string): string {
  const r = rel.trim();
  if (!r) throw new ImageGenError(`${what} 이(가) 비었습니다`);
  if (isAbsolute(r) || r.startsWith('~')) throw new ImageGenError(`${what} 은(는) 팀 작업 폴더 기준 상대 경로여야 합니다: ${rel}`);
  const abs = resolve(root, r);
  const relp = relative(root, abs);
  if (relp === '..' || relp.startsWith(`..${sep}`) || isAbsolute(relp)) throw new ImageGenError(`${what} 이(가) 팀 작업 폴더 밖을 가리킵니다: ${rel}`);
  // 이미 있는 가장 가까운 상위 폴더를 실제 경로로 풀어 다시 확인(링크로 밖을 가리키는 경우)
  let probe = abs;
  while (!existsSync(probe) && probe !== root) probe = dirname(probe);
  const realRoot = realpathSync(root);
  const realProbe = realpathSync(probe);
  const rr = relative(realRoot, realProbe);
  if (rr === '..' || rr.startsWith(`..${sep}`) || isAbsolute(rr)) throw new ImageGenError(`${what} 이(가) 링크를 거쳐 팀 작업 폴더 밖을 가리킵니다: ${rel}`);
  return abs;
}

export class ImageGenError extends Error {}

/** 파일 이름 정리: 글자·숫자·._- 만, 확장자는 .png */
export function cleanName(name: string | undefined, fallback: string): string {
  const base = basename((name ?? '').trim()).replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^\w.-]+/g, '_').replace(/^[._]+/, '').slice(0, 80);
  return `${base || fallback}.png`;
}

/** 이미 있으면 -2, -3 … 을 붙인다(덮어쓰지 않음) */
function freePath(dir: string, file: string): string {
  const ext = extname(file);
  const stem = file.slice(0, -ext.length);
  let p = join(dir, file);
  for (let i = 2; existsSync(p); i++) p = join(dir, `${stem}-${i}${ext}`);
  return p;
}

/** PNG 머리에서 크기·투명 여부(색 형식 4·6 이면 알파) */
export function pngInfo(file: string): { width: number; height: number; alpha: boolean } | null {
  const fd = openSync(file, 'r');
  try {
    const b = Buffer.alloc(33);
    if (readSync(fd, b, 0, 33, 0) < 33) return null;
    if (b.readUInt32BE(0) !== 0x89504e47 || b.toString('ascii', 12, 16) !== 'IHDR') return null;
    const colorType = b[25]!;
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), alpha: colorType === 4 || colorType === 6 };
  } finally { closeSync(fd); }
}

/** codex 출력·오류 → 사람이 알아보는 이유 */
export function explainFailure(out: string, code: number | null, timedOut: boolean, timeoutSec: number): string {
  if (timedOut) return `시간 제한(${timeoutSec}초)을 넘겨 멈췄습니다. 장수를 줄이거나 설정에서 시간 제한을 늘리세요.`;
  const s = out.toLowerCase();
  if (/usage limit|rate.?limit|429|quota|too many requests|limit reached|you've hit|reached your/.test(s)) return 'ChatGPT 구독의 사용 한도에 걸렸습니다. 한도가 풀린 뒤 다시 시도하세요(Codex 사용량은 ChatGPT 설정에서 볼 수 있습니다).';
  if (/not logged in|log ?in|login|401|unauthori[sz]ed|auth(entication)? (failed|required|error)|token.*expired|refresh token/.test(s)) return 'Codex 로그인이 필요합니다. 맥의 터미널에서 `codex login` 으로 ChatGPT 계정에 다시 로그인하세요.';
  if (/image_generation|image generation.*(disabled|not (enabled|available|supported))|unknown feature/.test(s)) return '이 Codex 에서 이미지 생성 기능을 쓸 수 없습니다(codex features list 에서 image_generation 확인, Codex 업데이트).';
  if (/content policy|safety|moderation|refus/.test(s)) return '요청이 콘텐츠 정책에 걸려 이미지가 만들어지지 않았습니다. 프롬프트를 바꿔 보세요.';
  return code === 0 ? '이미지가 만들어지지 않았습니다(Codex 가 이미지를 저장하지 않음).' : `codex 가 실패했습니다(종료 코드 ${code ?? '?'}).`;
}

/** codex 에 넘기는 지시(고정 규칙 + 요청) */
export function buildPrompt(req: ImageRequest, n: number, refs: number): string {
  const rules = [
    'You are an image generation worker. Use your built-in image generation tool to create the image(s) described below.',
    `Create exactly ${n} image${n > 1 ? 's' : ''}${n > 1 ? ' (separate images, not a grid or sheet)' : ''}.`,
    'Only generate images. Do NOT run shell commands, do NOT create, edit, move or delete any files, do NOT ask questions.',
    req.size && req.size !== 'auto' ? `Image size: ${req.size}.` : '',
    req.background === 'transparent' ? 'Background: fully transparent (PNG with alpha channel), no backdrop, no shadow plate.' : req.background === 'opaque' ? 'Background: opaque.' : '',
    refs ? `The ${refs} attached image${refs > 1 ? 's are' : ' is'} reference material: keep the same art style, palette, proportions and character design.` : '',
    'When finished, reply with the single word: done.',
  ].filter(Boolean);
  return `${rules.join('\n')}\n\nRequest:\n${req.prompt.trim()}`;
}

type Spawner = typeof spawn;

export class ImageGen {
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private busy: { teamId: string; since: string } | null = null;

  constructor(private readonly d: {
    store: Store;
    onChange?: () => void;
    /** ~/.codex (생성물은 그 아래 generated_images) */
    codexHome?: string;
    spawn?: Spawner;
    findCodex?: () => string | null;
    /** Hivelane 이 받아 둔 codex(시험용 바꿔 끼우기) */
    binPath?: () => string | null;
    now?: () => Date;
  }) {}

  config(): ImageGenConfig {
    return { ...DEFAULT_IMAGE_CONFIG, ...this.d.store.getKv<Partial<ImageGenConfig>>('image_gen', {}) };
  }

  setConfig(patch: Partial<ImageGenConfig>): ImageGenConfig {
    const next = { ...this.config(), ...patch };
    next.dailyLimit = Math.max(0, Math.min(500, Math.round(next.dailyLimit)));
    next.perCallMax = Math.max(1, Math.min(8, Math.round(next.perCallMax)));
    next.timeoutSec = Math.max(30, Math.min(1800, Math.round(next.timeoutSec)));
    if (next.codexPath !== null && !next.codexPath.trim()) next.codexPath = null;
    this.d.store.setKv('image_gen', next);
    this.d.onChange?.();
    return next;
  }

  codexPath(): string | null {
    const c = this.config().codexPath;
    if (c) return c;
    // 이 맥에 설치된 codex 가 있으면 그것 → 없으면 Hivelane 이 받아 둔 것(~/.hivelane/bin)
    return (this.d.findCodex ?? findCodex)() ?? (this.d.binPath ?? (() => binPath('codex')))();
  }

  /** 이 팀이 도구를 쓸 수 있나 */
  allowed(teamId: string, projectId: string | null): boolean {
    const c = this.config();
    if (!c.enabled) return false;
    if (c.scope === 'all') return true;
    return c.teamIds.includes(teamId) || (!!projectId && c.projectIds.includes(projectId));
  }

  private today(): string {
    const d = (this.d.now ?? (() => new Date()))();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  /** 오늘(이 맥 날짜) 만든 장수 */
  usedToday(): number {
    const rows = this.d.store.db.prepare("SELECT at, n_made FROM image_gen_log WHERE ok = 1 AND at >= ?").all(new Date(Date.now() - 2 * 86400_000).toISOString()) as { at: string; n_made: number }[];
    const day = this.today();
    return rows.filter((r) => { const d = new Date(r.at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` === day; }).reduce((a, r) => a + r.n_made, 0);
  }

  records(teamId: string | null, limit = 50): ImageGenRecord[] {
    const rows = (teamId
      ? this.d.store.db.prepare('SELECT * FROM image_gen_log WHERE team_id = ? ORDER BY id DESC LIMIT ?').all(teamId, limit)
      : this.d.store.db.prepare('SELECT * FROM image_gen_log ORDER BY id DESC LIMIT ?').all(limit)) as (Omit<ImageGenRecord, 'files' | 'ok'> & { files: string; ok: number })[];
    return rows.map((r) => ({ ...r, files: JSON.parse(r.files) as string[], ok: !!r.ok }));
  }

  view(): ImageGenView {
    return { config: this.config(), codexPath: this.codexPath(), usedToday: this.usedToday(), queue: this.waiting, running: this.busy, recent: this.records(null, 20) };
  }

  /** 요청을 검사하고 줄을 세워 하나씩 그린다 */
  async generate(caller: ImageCaller, req: ImageRequest): Promise<ImageResult> {
    const c = this.config();
    const started = Date.now();
    const fail = (error: string): ImageResult => {
      this.record(caller, req, req.n ?? 1, [], Date.now() - started, false, error);
      return { ok: false, files: [], ms: Date.now() - started, error, warnings: [] };
    };
    if (!c.enabled) return fail('이미지 생성이 꺼져 있습니다(설정 › 계정 › 이미지 생성(Codex)).');
    if (!this.allowed(caller.teamId, caller.projectId)) return fail('이 팀은 이미지 생성이 허용되지 않았습니다(설정 › 계정 › 이미지 생성(Codex) › 허용 범위).');
    if (!caller.worktree) return fail('이 팀은 작업 폴더(worktree)가 없어 이미지를 저장할 곳이 없습니다.');
    const n = Math.max(1, Math.round(req.n ?? 1));
    if (n > c.perCallMax) return fail(`한 번에 ${c.perCallMax}장까지 만들 수 있습니다(요청 ${n}장).`);
    const used = this.usedToday();
    if (used + n > c.dailyLimit) return fail(`오늘 이미지 상한(${c.dailyLimit}장)을 넘습니다 — 오늘 ${used}장 만듦, 요청 ${n}장. 내일 다시 하거나 설정에서 상한을 올리세요.`);
    if (!req.prompt?.trim()) return fail('prompt 가 비었습니다.');
    let outDir: string;
    let refs: string[];
    try {
      outDir = insideRoot(caller.worktree, req.out_dir, 'out_dir');
      refs = (req.reference_images ?? []).slice(0, 4).map((p) => {
        const abs = insideRoot(caller.worktree!, p, 'reference_images');
        if (!existsSync(abs) || !statSync(abs).isFile()) throw new ImageGenError(`참조 이미지가 없습니다: ${p}`);
        if (!/\.(png|jpe?g|webp|gif)$/i.test(abs)) throw new ImageGenError(`참조 이미지는 png·jpg·webp·gif 만 됩니다: ${p}`);
        return abs;
      });
      if ((req.reference_images?.length ?? 0) > 4) throw new ImageGenError('참조 이미지는 4장까지입니다.');
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const codex = this.codexPath();
    if (!codex || !existsSync(codex)) return fail('codex 를 찾지 못했습니다. ChatGPT 앱(또는 Codex CLI)을 설치하거나 설정에서 codex 경로를 지정하세요.');

    // 동시에 하나만: 앞 요청이 끝날 때까지 기다린다
    this.waiting++;
    this.d.onChange?.();
    const run = this.chain.then(async () => {
      this.waiting--;
      this.busy = { teamId: caller.teamId, since: new Date().toISOString() };
      this.d.onChange?.();
      try {
        return await this.runCodex(codex, caller, req, n, outDir, refs, c.timeoutSec, started);
      } finally {
        this.busy = null;
        this.d.onChange?.();
      }
    });
    this.chain = run.catch(() => {});
    return run;
  }

  private async runCodex(codex: string, caller: ImageCaller, req: ImageRequest, n: number, outDir: string, refs: string[], timeoutSec: number, started: number): Promise<ImageResult> {
    const genRoot = join(this.d.codexHome ?? join(homedir(), '.codex'), 'generated_images');
    const before = Date.now() - 1000;
    // 빈 임시 폴더에서 읽기 전용으로 돌린다(팀 파일을 건드릴 수 없게)
    const work = mkdtempSync(join(tmpdir(), 'hivelane-img-'));
    const args = ['exec', '--skip-git-repo-check', '--json', '-s', 'read-only', '-C', work, '--enable', 'image_generation', '--color', 'never', ...refs.flatMap((r) => ['-i', r]), '--', buildPrompt(req, n, refs.length)];
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(codex)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` };
    for (const k of Object.keys(env)) if (k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('HIVELANE_') || k === 'OPENAI_API_KEY') delete env[k];
    let out = '';
    let timedOut = false;
    const code = await new Promise<number | null>((done) => {
      const child = (this.d.spawn ?? spawn)(codex, args, { cwd: work, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const keep = (b: Buffer) => { out += b.toString(); if (out.length > 400_000) out = out.slice(-200_000); };
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); }, timeoutSec * 1000);
      child.on('error', (e) => { out += `\n${e.message}`; clearTimeout(timer); done(null); });
      child.on('close', (c) => { clearTimeout(timer); done(c); });
    });
    try { rmSync(work, { recursive: true, force: true }); } catch { /* 남아도 됨 */ }

    const found = this.findOutputs(out, genRoot, before).slice(0, n);
    const ms = Date.now() - started;
    if (!found.length) {
      const error = explainFailure(out, code, timedOut, timeoutSec);
      log.warn(`이미지 생성 실패(${caller.teamId}): ${error} · ${out.slice(-400)}`);
      this.record(caller, req, n, [], ms, false, error);
      return { ok: false, files: [], ms, error, warnings: [] };
    }
    mkdirSync(outDir, { recursive: true });
    const files: ImageFile[] = [];
    const base = cleanName(req.filename, `img_${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}`);
    found.forEach((src, i) => {
      const name = found.length > 1 ? base.replace(/\.png$/, `_${i + 1}.png`) : base;
      const dest = freePath(outDir, name);
      copyFileSync(src, dest);
      const info = pngInfo(dest);
      files.push({ path: relative(caller.worktree!, dest), width: info?.width ?? null, height: info?.height ?? null, alpha: info?.alpha ?? null, bytes: statSync(dest).size });
    });
    const warnings: string[] = [];
    if (files.length < n) warnings.push(`요청 ${n}장 중 ${files.length}장만 만들어졌습니다.`);
    if (req.background === 'transparent' && files.some((f) => f.alpha === false)) warnings.push('투명 배경을 요청했지만 알파 채널이 없는 이미지가 있습니다. 배경 제거가 필요할 수 있습니다.');
    this.record(caller, req, n, files.map((f) => f.path), ms, true, null, files.length);
    log.info(`이미지 ${files.length}장 생성(${caller.teamId}, ${Math.round(ms / 1000)}초)`);
    return { ok: true, files, ms, error: null, warnings };
  }

  /** 생성물 찾기: JSON 이벤트의 세션 id 폴더 → 출력에 적힌 경로 → 시작 뒤 새로 생긴 파일 */
  private findOutputs(out: string, genRoot: string, since: number): string[] {
    const isImg = (p: string) => /\.(png|jpe?g|webp)$/i.test(p);
    const fresh = (p: string) => { try { return statSync(p).mtimeMs >= since; } catch { return false; } };
    const list = (dir: string) => { try { return readdirSync(dir).map((f) => join(dir, f)).filter((p) => isImg(p) && fresh(p)).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs); } catch { return []; } };
    const ids = new Set<string>();
    for (const line of out.split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const e = JSON.parse(line) as Record<string, unknown>;
        for (const k of ['thread_id', 'session_id', 'conversation_id']) if (typeof e[k] === 'string') ids.add(e[k] as string);
      } catch { /* JSON 아님 */ }
    }
    for (const id of ids) { const l = list(join(genRoot, id)); if (l.length) return l; }
    const named = [...new Set(out.match(/\/[^\s"'`]+\.(?:png|jpe?g|webp)/gi) ?? [])].filter((p) => p.startsWith(genRoot) && existsSync(p) && fresh(p));
    if (named.length) return named;
    try {
      return readdirSync(genRoot).flatMap((d) => list(join(genRoot, d))).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
    } catch { return []; }
  }

  private record(caller: ImageCaller, req: ImageRequest, nReq: number, files: string[], ms: number, ok: boolean, error: string | null, nMade = files.length): void {
    try {
      this.d.store.db.prepare('INSERT INTO image_gen_log (at, team_id, project_id, by, prompt, out_dir, files, n_requested, n_made, ms, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(new Date().toISOString(), caller.teamId, caller.projectId, caller.by, (req.prompt ?? '').slice(0, 2000), req.out_dir ?? '', JSON.stringify(files), nReq, nMade, ms, ok ? 1 : 0, error);
    } catch (e) { log.warn('이미지 기록 실패', e); }
    this.d.onChange?.();
  }
}

/** 도구 결과 → 팀이 읽는 글 */
export function resultText(r: ImageResult): string {
  if (!r.ok) return `이미지 생성 실패: ${r.error}`;
  const lines = r.files.map((f) => `- ${f.path} (${f.width ?? '?'}×${f.height ?? '?'}${f.alpha === true ? ', 투명' : f.alpha === false ? ', 불투명' : ''}, ${Math.round(f.bytes / 1024)}KB)`);
  return [`이미지 ${r.files.length}장 생성 (${Math.round(r.ms / 1000)}초):`, ...lines, ...r.warnings.map((w) => `주의: ${w}`)].join('\n');
}
