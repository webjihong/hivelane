import { st } from '../i18n.ts';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AuthLoginView, LoginInfo } from '../../shared/types.ts';
import { logger } from '../log.ts';
import { binPath } from '../binaries.ts';

const log = logger('auth');

/** 팀이 쓰는 것과 같은 claude(SDK 패키지에 든 것 · 맥 앱은 ~/.hivelane/bin 에 받아 둔 것). 없으면 PATH 의 claude */
export function claudeBin(): string {
  return binPath('claude') ?? 'claude';
}

/** OSC 8 링크·ANSI 색 걷기 */
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\]8;;[^\u0007\u001b]*(\u0007|\u001b\\)/g, '').replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
}

/** 로그인 출력에서 첫 https 주소 */
export function findUrl(out: string): string | null {
  const m = stripAnsi(out).match(/https:\/\/\S+/);
  return m ? m[0] : null;
}

export async function loginInfo(bin = claudeBin(), env?: Record<string, string>): Promise<LoginInfo> {
  return new Promise((resolve) => {
    execFile(bin, ['auth', 'status', '--json'], { timeout: 15_000, cwd: tmpdir(), env: { ...process.env, ...env } }, (err, stdout) => {
      try {
        const d = JSON.parse(stdout) as { loggedIn?: boolean; authMethod?: string; loginExpiresAt?: string; email?: string; subscriptionType?: string };
        resolve({ loggedIn: !!d.loggedIn, method: d.authMethod ?? null, expiresAt: d.loginExpiresAt ?? null, email: d.email ?? null });
      } catch {
        resolve({ loggedIn: false, method: null, expiresAt: null, email: null, error: err?.message ?? st('상태를 읽지 못했습니다') });
      }
    });
  });
}

/** `claude auth login` 을 대신 띄워 링크를 보여 주고, 코드 붙여넣기를 받아 넘긴다. 로그인 자체는 사용자가 브라우저에서 한다. */
export class AuthLogin {
  view: AuthLoginView = { phase: 'idle', url: null, output: '', startedAt: null, error: null };
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** 넘긴 코드(출력에서 가리려고 이번 로그인 동안만 메모리에 둔다) */
  private sent: string[] = [];

  constructor(private opts: { onDone: () => void; bin?: string; /** 계정별 로그인 폴더(CLAUDE_CONFIG_DIR) */ env?: Record<string, string> }) {}

  /** quiet: 맥 브라우저를 띄우지 않는다(휴대폰에서 시작했을 때 — 아무도 없는 맥에 로그인 창이 뜨지 않게) */
  start(o: { quiet?: boolean } = {}): AuthLoginView {
    if (this.child) return this.view;
    const child = spawn(this.opts.bin ?? claudeBin(), ['auth', 'login', '--claudeai'], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...this.opts.env, NO_COLOR: '1', ...(o.quiet ? { BROWSER: '/usr/bin/true' } : {}) } });
    this.child = child;
    this.sent = [];
    this.view = { phase: 'waiting', url: null, output: '', startedAt: new Date().toISOString(), error: null, codeError: null };
    const add = (b: Buffer) => {
      if (this.child !== child) return;
      const text = stripAnsi(b.toString());
      // CLI 가 코드를 되풀이해 찍어도 화면·API 에 남지 않게 가린다
      this.view.output = this.sent.reduce((s, x) => s.split(x).join('••••'), this.view.output + text).slice(-4000);
      this.view.url ??= findUrl(this.view.output);
      if (this.sent.length && /full code|invalid|try again/i.test(text)) this.view.codeError = st('코드가 맞지 않습니다. 페이지의 코드를 처음부터 끝까지(가운데 # 포함) 복사해 다시 붙여 넣으세요.');
    };
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    child.stdin?.on('error', () => { /* 이미 끝난 명령에 코드를 씀 */ });
    child.on('error', (e) => { this.finish(child, 'failed', e.message); });
    child.on('exit', (code) => { this.finish(child, code === 0 ? 'done' : 'failed', code === 0 ? null : this.sent.length ? st('코드가 맞지 않거나 시간이 지났습니다. 다시 시작해 새 코드를 받으세요') : st('로그인이 끝나지 않았습니다(종료 코드 {code})', { code: code ?? st('신호') })); });
    this.timer = setTimeout(() => { this.cancel(st('10분 안에 끝나지 않아 멈췄습니다')); }, 600_000);
    return this.view;
  }

  /** 브라우저가 보여 준 인증 코드를 붙여 넣기 */
  code(code: string): AuthLoginView {
    if (!this.child?.stdin?.writable) throw new Error(st('진행 중인 로그인이 없습니다'));
    // 휴대폰에서 복사하면 줄바꿈·빈칸이 섞일 수 있다
    const clean = code.replace(/\s+/g, '');
    this.sent = [clean, ...clean.split('#')].filter((x) => x.length >= 4);
    this.view.codeError = null;
    this.child.stdin.write(`${clean}\n`);
    return this.view;
  }

  cancel(reason = st('취소했습니다')): AuthLoginView {
    if (this.child) { const c = this.child; c.kill('SIGTERM'); this.finish(c, 'failed', reason); }
    return this.view;
  }

  /** 이미 취소한 명령이 늦게 끝나도 새로 시작한 로그인을 건드리지 않는다 */
  private finish(child: ChildProcess, phase: 'done' | 'failed', error: string | null): void {
    if (this.child !== child) return;
    this.child = null;
    this.sent = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.view = { ...this.view, phase, error, codeError: null };
    if (phase === 'done') log.info('Claude 재로그인 완료'); else log.warn('Claude 재로그인 실패', error);
    this.opts.onDone();
  }
}
