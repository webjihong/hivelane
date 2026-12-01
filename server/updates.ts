/**
 * 새 버전 확인 — GitHub 최신 릴리스를 서버 시작 때와 6시간마다 본다.
 * 새 버전이 있으면 화면(지금 볼 것·설정·메뉴 막대)에 업데이트 방법과 함께 알리고, 버전마다 한 번 알림을 보낸다.
 * 업데이트: Homebrew 로 깔았으면 화면의 「업데이트하기」가 brew upgrade --cask hivelane 을 대신 돌린다(upgrade()).
 * DMG · 저장소는 사람이 한다(DMG 교체 · git pull). 깔리고 나면 서버가 한가할 때 스스로 새 버전으로 다시 뜬다(server/index.ts).
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import type { InstallKind, UpdateView, UpgradeState } from '../shared/types.ts';
import { st } from './i18n.ts';
import { logger } from './log.ts';
import type { Store } from './store.ts';
import { diskVersion, VERSION } from './version.ts';

const log = logger('update');
export const RELEASES_API = 'https://api.github.com/repos/webjihong/hivelane/releases/latest';
export const RELEASES_PAGE = 'https://github.com/webjihong/hivelane/releases/latest';
const EVERY_MS = 6 * 3600_000;

/** 1.2.10 > 1.2.9 처럼 숫자로 비교(앞의 v·뒤의 -beta 같은 꼬리는 무시) */
export function isNewer(latest: string, current: string): boolean {
  const n = (v: string) => v.replace(/^v/i, '').split(/[-+]/)[0]!.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const a = n(latest), b = n(current);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

/** 어떻게 설치했는지: brew(Homebrew cask) · app(DMG 로 옮긴 맥 앱) · source(저장소에서 직접) */
export function installKind(exists: (p: string) => boolean = existsSync, env: NodeJS.ProcessEnv = process.env): InstallKind {
  // 앱 안 서버가 아니면(저장소에서 직접 돌면) Homebrew 로 앱이 깔려 있어도 「소스」 — 업데이트는 git pull
  if (!env.ELECTRON_RUN_AS_NODE) return 'source';
  if (exists('/opt/homebrew/Caskroom/hivelane') || exists('/usr/local/Caskroom/hivelane')) return 'brew';
  return 'app';
}

/** brew 위치(launchd 아래는 PATH 가 짧다) */
export function findBrew(exists: (p: string) => boolean = existsSync): string | null {
  return ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((p) => exists(p)) ?? null;
}

const MARK = '__HIVELANE_BREW_EXIT__';
/** 로그 끝의 종료 표시 → 종료 코드(없으면 null) */
export function exitCodeOf(log: string): number | null {
  const m = log.match(new RegExp(`${MARK} (\\d+)\\s*$`));
  return m ? Number(m[1]) : null;
}
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

type UpgradeSaved = { startedAt: string; finishedAt: string | null; from: string; installed: string | null };

type Saved = { latest: string | null; url: string | null; publishedAt: string | null; notes: string | null; checkedAt: string | null; error: string | null };

export class UpdateChecker {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<UpdateView> | null = null;
  private readonly kind: InstallKind;

  constructor(private readonly d: {
    store: Store;
    notify: (title: string, body: string, url: string) => void;
    onChange: () => void;
    fetch?: typeof fetch;
    kind?: InstallKind;
    current?: string;
    /** brew 업데이트 기록 파일(~/.hivelane/logs/brew-upgrade.log) */
    upgradeLog?: string;
    brew?: string | null;
    diskVersion?: () => string;
  }) {
    this.kind = d.kind ?? installKind();
  }

  private get current(): string { return this.d.current ?? VERSION; }

  view(): UpdateView {
    const s = this.d.store.getKv<Saved>('update_check', { latest: null, url: null, publishedAt: null, notes: null, checkedAt: null, error: null });
    return { current: this.current, ...s, hasUpdate: !!s.latest && isNewer(s.latest, this.current), install: this.kind, upgrade: this.upgradeState() };
  }

  private upgrading = false;

  /** 화면의 「업데이트하기」: brew update → brew upgrade --cask hivelane 을 뒤에서 돌린다(동시에 하나만) */
  upgrade(): UpdateView {
    if (this.kind !== 'brew') throw new Error(st('Homebrew 로 설치한 경우에만 앱에서 바로 업데이트할 수 있습니다'));
    if (this.upgradeState()?.state === 'running') return this.view();
    const brew = this.d.brew === undefined ? findBrew() : this.d.brew;
    if (!brew) throw new Error(st('brew 를 찾지 못했습니다(/opt/homebrew/bin/brew)'));
    const file = this.d.upgradeLog;
    if (!file) throw new Error('no upgrade log path');
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'w');
    writeSync(fd, `$ brew update && brew upgrade --cask hivelane   (${new Date().toISOString()})\n`);
    // 서버가 새 버전으로 다시 뜨는 중에도 brew 는 끝까지 가도록 떼어서 돌리고, 결과는 파일로 받는다
    const script = `"$0" update --quiet || echo "(brew update failed — continuing)"; "$0" upgrade --cask hivelane; echo "${MARK} $?"`;
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dirname(brew)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOMEBREW_NO_ENV_HINTS: '1', HOMEBREW_NO_AUTO_UPDATE: '1', NONINTERACTIVE: '1' };
    for (const k of Object.keys(env)) if (k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('HIVELANE_')) delete env[k];
    const child = spawn('/bin/sh', ['-c', script, brew], { detached: true, stdio: ['ignore', fd, fd], env });
    closeSync(fd);
    this.upgrading = true;
    this.d.store.setKv('update_upgrade', { startedAt: new Date().toISOString(), finishedAt: null, from: this.current, installed: null } satisfies UpgradeSaved);
    const done = () => {
      if (!this.upgrading) return;
      this.upgrading = false;
      const prev = this.d.store.getKv<UpgradeSaved | null>('update_upgrade', null);
      if (prev) this.d.store.setKv('update_upgrade', { ...prev, finishedAt: new Date().toISOString(), installed: (this.d.diskVersion ?? diskVersion)() } satisfies UpgradeSaved);
      log.info(`brew upgrade 끝: ${this.upgradeState()?.state}`);
      this.d.onChange();
    };
    child.on('exit', done);
    child.on('error', (e) => { log.warn('brew 실행 실패', e); done(); });
    child.unref();
    log.info('brew upgrade --cask hivelane 시작');
    this.d.onChange();
    return this.view();
  }

  /** 마지막 brew 업데이트 상태(로그 끝부분 포함) */
  upgradeState(): UpgradeState | null {
    const s = this.d.store.getKv<UpgradeSaved | null>('update_upgrade', null);
    if (!s || !this.d.upgradeLog) return null;
    let raw = '';
    let mtime = 0;
    try { raw = readFileSync(this.d.upgradeLog, 'utf8'); mtime = statSync(this.d.upgradeLog).mtimeMs; } catch { /* 없음 */ }
    const code = exitCodeOf(raw);
    const text = stripAnsi(raw.replace(new RegExp(`\\n?${MARK} \\d+\\s*$`), '')).slice(-4000);
    // 서버가 중간에 다시 떴으면(새 버전 감지) brew 는 떼어 돌아 계속 간다: 기록이 최근이면 아직 도는 중으로 본다
    const state: UpgradeState['state'] = this.upgrading || (code === null && !s.finishedAt && Date.now() - mtime < 10 * 60_000) ? 'running' : code === 0 ? 'done' : 'failed';
    return { state, startedAt: s.startedAt, finishedAt: s.finishedAt, from: s.from, installed: s.installed, log: text };
  }

  start(): void {
    if (process.env.HIVELANE_NO_UPDATE_CHECK) return;
    setTimeout(() => void this.check(), 20_000).unref();
    this.timer = setInterval(() => void this.check(), EVERY_MS);
    this.timer.unref();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** 지금 확인(동시에 여러 번 눌러도 한 번만) */
  check(): Promise<UpdateView> {
    this.running ??= this.doCheck().finally(() => { this.running = null; });
    return this.running;
  }

  private async doCheck(): Promise<UpdateView> {
    const prev = this.view();
    const now = new Date().toISOString();
    try {
      const r = await (this.d.fetch ?? fetch)(RELEASES_API, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'hivelane-update-check' }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`GitHub ${r.status}`);
      const j = (await r.json()) as { tag_name?: string; html_url?: string; published_at?: string; body?: string; draft?: boolean; prerelease?: boolean };
      if (!j.tag_name) throw new Error('no tag');
      const latest = j.tag_name.replace(/^v/i, '');
      this.d.store.setKv('update_check', { latest, url: j.html_url ?? RELEASES_PAGE, publishedAt: j.published_at ?? null, notes: (j.body ?? '').slice(0, 4000) || null, checkedAt: now, error: null } satisfies Saved);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.warn(`새 버전 확인 실패: ${msg}`);
      this.d.store.setKv('update_check', { latest: prev.latest, url: prev.url, publishedAt: prev.publishedAt, notes: prev.notes, checkedAt: now, error: msg } satisfies Saved);
    }
    const v = this.view();
    if (v.hasUpdate && v.latest && this.d.store.getKv<string | null>('update_notified', null) !== v.latest) {
      this.d.store.setKv('update_notified', v.latest);
      this.d.notify(st('새 버전 {v} 이 나왔습니다', { v: v.latest }), howTo(v.install), v.url ?? RELEASES_PAGE);
    }
    this.d.onChange();
    return v;
  }
}

/** 설치 방식에 맞는 업데이트 방법 한 줄 */
export function howTo(kind: InstallKind): string {
  if (kind === 'brew') return st('Hivelane 의 「업데이트하기」를 누르거나 터미널에서 brew upgrade --cask hivelane — 일하는 팀이 없을 때 서버가 새 버전으로 저절로 다시 시작합니다.');
  if (kind === 'app') return st('릴리스 페이지에서 새 DMG 를 받아 응용 프로그램 폴더의 Hivelane 을 바꾸세요. 일하는 팀이 없을 때 서버가 새 버전으로 저절로 다시 시작합니다.');
  return st('저장소에서 git pull 후 npm run service:restart 를 실행하세요.');
}
