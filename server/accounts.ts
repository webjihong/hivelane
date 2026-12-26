/**
 * AI 계정 여러 개.
 * - claude: 계정마다 로그인 폴더(CLAUDE_CONFIG_DIR)를 따로 둔다. 'default' 는 이 맥의 기본 로그인(~/.claude)을 그대로 쓴다.
 * - 역할(템플릿)·총괄마다 계정을 고르고, 안 고르면 설정의 기본 계정을 쓴다.
 * - 계정별 로그인(claude auth login 대행)과 플랜 사용량을 따로 본다.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AccountSwitchView, AcctLoginRecord, AcctUsageSnap, AiAccount, AiAccountView, AuthLoginView, Provider, TemplateRole, UsageView } from '../shared/types.ts';
import type { AppConfig } from './config.ts';
import { AuthLogin } from './po/auth.ts';
import { CodexLogin, CodexUsage } from './agents/codex.ts';
import { PlanUsage } from './po/usage.ts';
import type { Store } from './store.ts';
import { newId, nowIso } from './util.ts';
import { authVerdict } from './agents/authError.ts';
import { st } from './i18n.ts';

const KEY = 'ai_accounts';
const OVERRIDE_KEY = 'acct_override';
const LOGIN_LOG = 'acct_login_log';
const LOGIN_STATE = 'acct_login_state';
/** 어느 접속에서 로그인을 눌렀나 */
export interface LoginBy { from: 'mac' | 'remote'; device: string | null; login: string | null }
/** 계정마다: 마지막으로 본 로그인 이메일 · 풀렸다고 알렸는지 · 인증 거절을 알린 시각 */
type LoginState = { email: string | null; lost: boolean; refusedAt?: number };
/** login: 사용량이 아니라 로그인이 풀려서 돌려쓰는 중 */
type Override = { to: string; at: string; auto: boolean; login?: boolean };
/**
 * 로그인이 풀려 막힌 계정(DB 에 남겨 재시작 뒤에도 유지) — 이 계정으로는 새 턴을 시작하지 않는다.
 * why: lost = 로그인 상태가 풀림으로 나옴 · refused = 턴이 인증 거절로 끝남 · expiresAt: 막힐 때의 만료일(다시 로그인했는지 가리는 데 씀)
 */
type Block = { at: string; why: 'lost' | 'refused'; expiresAt: string | null };
const BLOCKED = 'acct_blocked';
/** 만료 알림: 계정마다 { 만료일, 알린 단계(7일 · 1일) } */
const EXPIRY = 'acct_expiry_told';
const DAY = 86_400_000;
export const DEFAULT_ACCOUNT: AiAccount = { id: 'default', provider: 'claude', get name() { return st('이 맥 기본 계정'); }, configDir: null, created_at: '1970-01-01T00:00:00.000Z' };
/** 이 맥의 기본 Codex 로그인(~/.codex) */
export const DEFAULT_CODEX: AiAccount = { id: 'codex', provider: 'codex', get name() { return st('이 맥 Codex'); }, configDir: null, created_at: '1970-01-01T00:00:00.000Z' };
const BUILTIN = new Set(['default', 'codex']);
/** 사용량을 읽는 쪽(Claude 는 PlanUsage, Codex 는 CodexUsage) */
type UsageSource = { last: UsageView; refresh(): Promise<void> };

export class AccountManager {
  private usages = new Map<string, UsageSource>();
  private logins = new Map<string, AuthLogin | CodexLogin>();
  private by = new Map<string, LoginBy>();

  constructor(private deps: { cfg: AppConfig; store: Store; onChange: () => void; defaultUsage?: PlanUsage; makeUsage?: (env: Record<string, string>, provider: Provider) => UsageSource; /** 전환을 권하거나 자동으로 바꿨을 때 알림 */ notify?: (title: string, body: string, to?: { url: string; tag: string }) => void; /** 시험용 로그인 명령 */ loginBin?: Partial<Record<Provider, string>> }) {
    if (deps.defaultUsage) this.usages.set('default', deps.defaultUsage);
  }

  private saved(): AiAccount[] {
    return this.deps.store.getKv<AiAccount[]>(KEY, []).filter((a) => !BUILTIN.has(a.id));
  }

  /**
   * 내 Claude 계정(직접 추가한 것)이 있으면 「이 맥 기본 계정」(~/.claude, 터미널 Claude Code 와 같은 로그인)은 숨긴다.
   * 터미널에서 /login 으로 계정을 바꾸면 팀 계정까지 바뀌는 일을 막는다. 추가한 계정이 모두 로그인 안 된 것으로 확인되면 다시 보인다.
   */
  hidesDefault(): boolean {
    const mine = this.saved().filter((a) => a.provider === 'claude');
    return mine.some((a) => this.usages.get(a.id)?.last?.login?.loggedIn !== false);
  }

  /** 쓸 수 있는 계정 목록(숨긴 이 맥 기본 계정 제외) */
  list(): AiAccount[] {
    return [...(this.hidesDefault() ? [] : [DEFAULT_ACCOUNT]), DEFAULT_CODEX, ...this.saved()];
  }

  get(id: string | null | undefined): AiAccount | null {
    return id ? this.list().find((a) => a.id === id) ?? null : null;
  }

  /**
   * 역할·총괄이 고른 계정 → 실제로 쓸 계정(없거나 지워졌으면 기본 계정 → 이 맥 기본).
   * Codex 는 PM 이 맡기는 독립 세션 팀원만 쓸 수 있다(allowCodex). 그 밖에서 Codex 를 고르면 기본(Claude) 계정.
   */
  resolve(id: string | null | undefined, allowCodex = false): AiAccount {
    const ok = (a: AiAccount | null) => (a && (allowCodex || a.provider === 'claude') ? a : null);
    const def = this.get(this.deps.store.getSettings().defaultAccount);
    const firstMine = this.list().find((a) => a.provider === 'claude') ?? DEFAULT_ACCOUNT;
    return ok(this.get(id)) ?? (def?.provider === 'claude' ? def : null) ?? firstMine;
  }

  /** 이 계정으로 claude 를 띄울 때 붙일 환경 변수 */
  env(acc: AiAccount): Record<string, string> {
    if (!acc.configDir) return {};
    return acc.provider === 'codex' ? { CODEX_HOME: acc.configDir } : { CLAUDE_CONFIG_DIR: acc.configDir };
  }

  add(name: string, provider: Provider = 'claude'): AiAccount {
    const id = newId('acc');
    const configDir = join(this.deps.cfg.home, 'accounts', id, provider);
    mkdirSync(configDir, { recursive: true });
    const acc: AiAccount = { id, provider, name: name.trim() || st('새 계정'), configDir, created_at: nowIso() };
    this.save([...this.saved(), acc]);
    this.deps.onChange();
    return acc;
  }

  rename(id: string, name: string): AiAccount {
    if (BUILTIN.has(id)) throw new Error(st('이 맥 기본 계정은 이름을 바꿀 수 없습니다'));
    const list = this.saved();
    const acc = list.find((a) => a.id === id);
    if (!acc) throw new Error(st('없는 계정입니다'));
    acc.name = name.trim() || acc.name;
    this.save(list);
    this.deps.onChange();
    return acc;
  }

  /** 지운 계정을 쓰던 역할·총괄은 기본 계정으로 돌아간다(resolve). 로그인 폴더도 지운다. */
  remove(id: string): void {
    if (BUILTIN.has(id)) throw new Error(st('이 맥 기본 계정은 지울 수 없습니다'));
    const acc = this.get(id);
    if (!acc) return;
    this.logins.get(id)?.cancel(st('계정을 지웠습니다'));
    this.logins.delete(id);
    this.usages.delete(id);
    this.unblock(id);
    this.save(this.saved().filter((a) => a.id !== id));
    const s = this.deps.store.getSettings();
    if (s.defaultAccount === id) this.deps.store.saveSettings({ defaultAccount: 'default' });
    if (s.poAccount === id) this.deps.store.saveSettings({ poAccount: null });
    if (acc.configDir && acc.configDir.startsWith(join(this.deps.cfg.home, 'accounts'))) rmSync(join(acc.configDir, '..'), { recursive: true, force: true });
    this.deps.onChange();
  }

  usage(id: string): UsageSource {
    let u = this.usages.get(id);
    if (!u) {
      const acc = this.get(id) ?? (id === 'default' ? DEFAULT_ACCOUNT : this.resolve(id));
      u = this.deps.makeUsage ? this.deps.makeUsage(this.env(acc), acc.provider)
        : acc.provider === 'codex' ? new CodexUsage({ env: this.env(acc), onChange: () => { this.watchLogin(id); this.deps.onChange(); } })
        : new PlanUsage({ env: this.env(acc), onChange: () => { this.watchLogin(id); this.deps.onChange(); } });
      this.usages.set(id, u);
    }
    return u;
  }

  login(id: string): AuthLogin | CodexLogin {
    let l = this.logins.get(id);
    if (!l) {
      const acc = this.get(id);
      if (!acc) throw new Error(st('없는 계정입니다'));
      const onDone = () => void this.loginEnded(id);
      const bin = this.deps.loginBin?.[acc.provider];
      l = acc.provider === 'codex' ? new CodexLogin({ env: this.env(acc), onDone, bin }) : new AuthLogin({ env: this.env(acc), onDone, bin });
      this.logins.set(id, l);
    }
    return l;
  }

  startLogin(id: string, by: LoginBy): AuthLoginView {
    const l = this.login(id);
    this.watchLogin(id);
    this.by.set(id, by);
    const v = l.start({ quiet: by.from === 'remote' });
    this.deps.onChange();
    return v;
  }

  sendCode(id: string, code: string, by: LoginBy): AuthLoginView {
    const v = this.login(id).code(code);
    this.by.set(id, by);
    return v;
  }

  /** 로그인하는 중인 계정 이름 */
  loggingIn(): string[] { return [...this.logins].filter(([, l]) => l.view.phase === 'waiting').map(([id]) => this.get(id)?.name ?? id); }
  private loginStates(): Record<string, LoginState> { return this.deps.store.getKv<Record<string, LoginState>>(LOGIN_STATE, {}); }
  private setLoginState(id: string, s: LoginState): void { this.deps.store.setKv(LOGIN_STATE, { ...this.loginStates(), [id]: s }); }
  private lastLogin(id: string): AcctLoginRecord | null { return this.deps.store.getKv<AcctLoginRecord[]>(LOGIN_LOG, []).find((r) => r.account_id === id) ?? null; }

  /** 로그인 명령이 끝남. 성공이면 어느 계정이 됐는지 확인해 기록하고, 원격에서 했거나 다른 계정이면 알린다 */
  private async loginEnded(id: string): Promise<void> {
    const ok = this.logins.get(id)?.view.phase === 'done';
    const prev = this.loginStates()[id]?.email ?? null;
    const by = this.by.get(id) ?? { from: 'mac', device: null, login: null };
    this.deps.onChange();
    const u = this.usage(id);
    // 로그인 전에 시작한 조회가 돌고 있으면 그 결과를 돌려받으므로 한 번 더 읽는다
    await u.refresh().catch(() => {});
    if (ok) {
      await u.refresh().catch(() => {});
      const acc = this.get(id);
      if (!acc) return; // 그 사이 지운 계정
      const email = u.last?.login?.email ?? null;
      const changed = !!prev && !!email && prev.toLowerCase() !== email.toLowerCase();
      const rec: AcctLoginRecord = { at: nowIso(), account_id: id, name: acc.name, ...by, email, prev_email: changed ? prev : null, changed };
      this.deps.store.setKv(LOGIN_LOG, [rec, ...this.deps.store.getKv<AcctLoginRecord[]>(LOGIN_LOG, [])].slice(0, 200));
      this.setLoginState(id, { email: email ?? prev, lost: false });
      if (u.last?.login?.loggedIn !== false || u.last.login.error) this.unblock(id);
      this.watchLogin(id);
      const where = by.from === 'remote' ? st('원격({device})', { device: by.device ?? '?' }) : st('맥');
      const to = { url: `/#settings/accounts/${id}`, tag: `acct-login-${id}` };
      if (changed) this.deps.notify?.(st('다른 계정으로 로그인됨'), st('「{name}」에 {where}에서 전과 다른 계정으로 로그인했습니다. 설정 › AI 계정에서 확인하세요.', { name: acc.name, where }), to);
      else if (by.from === 'remote') this.deps.notify?.(st('AI 계정 로그인'), st('「{name}」에 {where}에서 로그인했습니다.', { name: acc.name, where }), to);
      // 막힌 계정이 아닌 다른 계정에 로그인했으면 어느 계정이 막혔는지 알려 준다
      const stuck = Object.keys(this.blocks()).filter((x) => x !== id && this.inUse(x)).map((x) => this.get(x)).filter((a): a is AiAccount => !!a);
      if (stuck.length) this.deps.notify?.(st('지금 막힌 계정은 「{blocked}」입니다', { blocked: stuck.map((a) => a.name).join('」, 「') }), st('방금 로그인한 계정은 「{name}」입니다. 눌러서 「{blocked}」에 로그인하면 멈춘 일이 이어집니다.', { name: acc.name, blocked: stuck[0]!.name }), { url: `/#settings/accounts/${stuck[0]!.id}`, tag: `acct-login-${stuck[0]!.id}` });
    }
    this.deps.onChange();
  }

  /** 사용량을 읽을 때마다: 로그인돼 있던 계정이 풀렸으면 한 번 알린다 */
  watchLogin(id: string): void {
    const login = this.usages.get(id)?.last?.login;
    if (login?.loggedIn && this.recovered(id) === null) this.pruneOverrides(id);
    if (!login || login.error || this.logins.get(id)?.view.phase === 'waiting') return;
    const s = this.loginStates()[id];
    if (login.loggedIn) {
      const email = login.email ?? s?.email ?? null;
      if (!s || s.lost || s.email !== email) this.setLoginState(id, { ...s, email, lost: false });
      const back = this.recovered(id);
      if (back) this.unblock(id);
      // 정말 다시 로그인했으면 다음에 풀릴 때 바로 알린다
      if (back === 'login') { const { refusedAt: _, ...rest } = this.loginStates()[id]!; this.setLoginState(id, rest); }
      if (back) this.pruneOverrides(id);
      this.checkExpiry(id);
    } else if (s && !s.lost) {
      this.setLoginState(id, { ...s, lost: true });
      this.block(id, 'lost');
    }
  }

  /* ---------- 로그인이 풀린 계정: 새 턴을 멈추고 기다린다 ---------- */

  private blocks(): Record<string, Block> { return this.deps.store.getKv<Record<string, Block>>(BLOCKED, {}); }
  private isBlocked(id: string): boolean { return !!this.blocks()[id]; }

  private block(id: string, why: Block['why']): void {
    const b = this.blocks();
    // 거절로 막힌 뒤 로그인 상태까지 풀린 것으로 나오면 그쪽이 더 확실하다(다시 로그인됨으로 바뀌면 바로 푼다)
    if (b[id] && (b[id].why === why || why === 'refused')) return;
    const first = !b[id];
    b[id] = { at: b[id]?.at ?? nowIso(), why, expiresAt: b[id]?.expiresAt ?? this.usages.get(id)?.last?.login?.expiresAt ?? null };
    this.deps.store.setKv(BLOCKED, b);
    if (first) { this.askLogin(id); this.deps.onChange(); }
  }

  private unblock(id: string): void {
    this.maybe.delete(id);
    const b = this.blocks();
    if (!b[id]) return;
    delete b[id];
    this.deps.store.setKv(BLOCKED, b);
    this.deps.onChange();
  }

  /** 막힌 계정이 다시 되는가: 풀림 → 로그인됨 · 만료일이 뒤로 감(터미널 등 다른 곳에서 로그인) · 막힌 뒤 서버가 이 로그인으로 사용량을 내줌 */
  private recovered(id: string): 'login' | 'works' | null {
    const b = this.blocks()[id];
    const u = this.usages.get(id)?.last;
    if (!b || !u?.login?.loggedIn) return null;
    if (b.why === 'lost') return 'login';
    const exp = Date.parse(u.login.expiresAt ?? '');
    if (b.expiresAt && exp > Date.parse(b.expiresAt) + 3600_000) return 'login';
    return u.available && !u.error && Date.parse(u.takenAt ?? '') > Date.parse(b.at) + 4 * 60_000 ? 'works' : null;
  }

  /** 「인증 거절」이 한 번뿐이라 아직 확실하지 않은 계정 → 그 시각 */
  private maybe = new Map<string, number>();

  /**
   * 실패한 턴이 로그인 문제인지 판정한다. 맞으면 그 계정을 막고 true(부르는 쪽은 되풀이하지 말고 계정을 다시 고르거나 기다린다).
   * 문구만으로 확실하지 않으면 로그인 상태를 새로 읽어 확인한다 — 네트워크·서버 오류는 false(예전처럼 다시 시도).
   */
  async judge(id: string, res: { ok: boolean; interrupted: boolean; error: string | null; authFailed?: boolean }): Promise<boolean> {
    if (res.ok) this.maybe.delete(id);
    if (res.ok || res.interrupted) return false;
    const v = authVerdict(res.error, res.authFailed);
    if (v === 'no') return false;
    if (v === 'maybe' && !this.isBlocked(id)) {
      const from = Date.now();
      const u = this.usage(id);
      await u.refresh().catch(() => {});
      const l = u.last?.login;
      if (!(l && !l.error && !l.loggedIn)) {
        // 방금 서버가 이 로그인을 받아 줬으면 지나가는 거절이다
        if (l?.loggedIn && u.last.available && !u.last.error && Date.parse(u.last.takenAt ?? '') >= from - 5000) return false;
        const before = this.maybe.get(id);
        this.maybe.set(id, from);
        if (!before || from - before > 15 * 60_000) return false; // 이어서 두 번 거절되면 막는다
      }
    }
    this.block(id, 'refused');
    // 로그인 상태도 풀린 것으로 나오는지 바로 읽어 둔다 — 그래야 다시 로그인했을 때 기다리지 않고 푼다
    void this.usage(id).refresh().then(() => this.watchLogin(id), () => {});
    return true;
  }

  /** 부작용 없이: 이 선택으로 지금 턴을 시작하면 로그인을 기다려야 하는가 — 막힌 계정(없으면 null = 시작해도 됨) */
  waitingOn(accountId: string | null | undefined, allowCodex = false): AiAccount | null {
    const acc = this.resolve(accountId, allowCodex);
    const { mode } = this.deps.store.getSettings().accountSwitch;
    const o = mode === 'off' ? undefined : this.overrides()[acc.id];
    const use = (o && this.get(o.to)) || acc;
    if (!this.isBlocked(use.id) || (mode === 'auto' && this.next(acc.id)) || (use.id !== acc.id && this.usable(acc.id))) return null;
    return use;
  }

  private usable(id: string): boolean { return !this.isBlocked(id) && this.usages.get(id)?.last?.login?.loggedIn !== false; }

  /** 실제로 쓰는 계정인가: 기본 · 총괄 · 역할(템플릿·일하는 팀) · 전환 순서 · 돌려쓰는 중 */
  inUse(id: string): boolean {
    const { store } = this.deps;
    const s = store.getSettings();
    const picks = [null, s.poAccount, ...store.listOrgs().map((o) => o.po_account)].map((x) => this.resolve(x).id);
    const roles = [...store.listTemplates().map((t) => t.roles), ...store.listTeams("state NOT IN ('done','failed','archived')").map((t) => store.getKv<TemplateRole[]>(`roles:${t.id}`, []))].flat();
    return picks.includes(id) || s.accountSwitch.order.includes(id) || Object.values(this.overrides()).some((o) => o.to === id)
      || roles.some((r) => (r.key === 'pm' || r.mode === 'session') && this.resolve(r.account, r.key !== 'pm').id === id);
  }

  /** 로그인 만료 7일 전·1일 전에 한 번씩(같은 만료일에 대해). 다시 로그인해 만료일이 바뀌면 처음부터. 만료일을 모르면 알리지 않는다 */
  checkExpiry(id: string, now = Date.now()): void {
    const at = this.usages.get(id)?.last?.login?.expiresAt;
    const exp = Date.parse(at ?? '');
    const acc = this.get(id);
    if (!at || !acc || Number.isNaN(exp)) return;
    const all = this.deps.store.getKv<Record<string, { exp: string; stage: number }>>(EXPIRY, {});
    // 만료일이 조금 흔들리는 것(반나절 안)은 같은 만료일로 본다
    const told = all[id] && Math.abs(Date.parse(all[id].exp) - exp) < DAY / 2 ? all[id].stage : 99;
    const left = exp - now;
    const stage = left <= 0 ? 0 : left <= DAY ? 1 : left <= 7 * DAY ? 7 : 99;
    if (!stage || stage >= told || this.isBlocked(id) || !this.inUse(id)) return;
    this.deps.store.setKv(EXPIRY, { ...all, [id]: { exp: at, stage } });
    const d = new Date(exp);
    const when = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    this.deps.notify?.(stage === 1 ? st('AI 계정 로그인이 하루 안에 만료됩니다') : st('AI 계정 로그인이 {n}일 뒤 만료됩니다', { n: Math.ceil(left / DAY) }), st('「{name}」 {when} 만료. 그 전에 눌러서 다시 로그인하면 일이 멈추지 않습니다(휴대폰에서도 됩니다).', { name: acc.name, when }), { url: `/#settings/accounts/${id}`, tag: `acct-expiry-${id}` });
  }

  /** 막힌 계정 알림 — 팀마다가 아니라 계정마다 한 번(다시 로그인할 때까지 · 풀렸다 막혔다 해도 6시간에 한 번) */
  private askLogin(id: string): void {
    const acc = this.get(id); // 숨긴 이 맥 기본 계정은 알리지 않는다
    const s = this.loginStates()[id] ?? { email: null, lost: false };
    if (!acc || Date.now() - (s.refusedAt ?? 0) < 6 * 3600_000) return;
    this.setLoginState(id, { ...s, refusedAt: Date.now() });
    const { mode } = this.deps.store.getSettings().accountSwitch;
    const to = mode === 'off' ? null : this.next(id);
    const then = !to ? st('이 계정을 쓰는 팀·총괄은 다시 로그인할 때까지 기다렸다가 저절로 이어서 합니다.') : mode === 'auto' ? st('그동안 {to} 으로 바꿔 씁니다.', { to: to.name }) : st('기다리지 않으려면 설정 › AI 계정에서 {to} 으로 전환하세요.', { to: to.name });
    this.deps.notify?.(st('AI 계정 로그인 필요'), `${st('「{name}」 로그인이 풀렸습니다. 눌러서 다시 로그인하세요(휴대폰에서도 됩니다).', { name: acc.name })} ${then}`, { url: `/#settings/accounts/${id}`, tag: `acct-login-${id}` });
  }

  /** 계정 사용량을 모두 새로 읽는다(기본 계정은 서버가 따로 주기적으로 읽음) */
  async refreshAll(): Promise<void> {
    await Promise.allSettled(this.list().map((a) => this.usage(a.id).refresh()));
  }

  views(usedBy: (id: string) => string[]): AiAccountView[] {
    const def = this.resolve(null).id;
    const idle: AuthLoginView = { phase: 'idle', url: null, output: '', startedAt: null, error: null };
    return this.list().map((a) => ({
      ...a,
      usage: (this.usages.get(a.id)?.last as UsageView | undefined) ?? null,
      loginFlow: this.logins.get(a.id)?.view ?? idle,
      isDefault: a.id === def,
      usedBy: usedBy(a.id),
      peakPct: this.peak(a.id),
      lastLogin: this.lastLogin(a.id),
      blockedAt: this.blocks()[a.id]?.at ?? null,
    }));
  }

  /** 이 계정의 claude 설정 폴더(대화 기록은 그 안 projects 폴더에 작업 폴더별로 세션 파일(.jsonl)로 있음) */
  configDirOf(acc: AiAccount): string {
    if (acc.provider === 'codex') return acc.configDir ?? process.env.CODEX_HOME ?? join(homedir(), '.codex');
    return acc.configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  }

  /** Codex 대화 기록(sessions 아래 rollout-…-<id>.jsonl[.zst])을 다른 Codex 계정 폴더로 복사 */
  private carryCodex(sessionId: string, from: AiAccount, to: AiAccount): boolean {
    const src = join(this.configDirOf(from), 'sessions');
    const dst = join(this.configDirOf(to), 'sessions');
    if (src === dst) return true;
    const walk = (dir: string, rel: string, depth: number): string | null => {
      let names: string[] = [];
      try { names = readdirSync(dir); } catch { return null; }
      for (const n of names) {
        if (n.includes(sessionId) && n.startsWith('rollout-')) return join(rel, n);
        if (depth < 4 && /^\d+$/.test(n)) { const r = walk(join(dir, n), join(rel, n), depth + 1); if (r) return r; }
      }
      return null;
    };
    const rel = walk(src, '', 0);
    if (!rel) return false;
    try { mkdirSync(join(dst, rel, '..'), { recursive: true }); cpSync(join(src, rel), join(dst, rel)); return true; } catch { return false; }
  }

  /**
   * 대화 기록(세션 파일)을 다른 계정 폴더로 복사한다. 대화 기록은 이 맥의 파일일 뿐이라
   * 새 계정 폴더에 같은 파일이 있으면 그 계정으로 이어 쓸 수 있다(터미널에서 /login 으로 계정만 바꿀 때와 같음).
   * 찾지 못하면 false.
   */
  carrySession(sessionId: string, from: AiAccount, to: AiAccount): boolean {
    if (!/^[\w-]+$/.test(sessionId)) return false;
    if (from.provider !== to.provider) return false; // Claude ↔ Codex 는 대화 형식이 달라 이어 쓸 수 없다
    if (to.provider === 'codex') return this.carryCodex(sessionId, from, to);
    const src = join(this.configDirOf(from), 'projects');
    const dst = join(this.configDirOf(to), 'projects');
    if (src === dst) return true;
    let dirs: string[] = [];
    try { dirs = readdirSync(src); } catch { return false; }
    for (const d of dirs) {
      const f = join(src, d, `${sessionId}.jsonl`);
      if (!existsSync(f)) continue;
      try {
        mkdirSync(join(dst, d), { recursive: true });
        cpSync(f, join(dst, d, `${sessionId}.jsonl`));
        // 서브에이전트 기록 등 세션 폴더가 있으면 같이
        const sub = join(src, d, sessionId);
        if (existsSync(sub)) cpSync(sub, join(dst, d, sessionId), { recursive: true });
        return true;
      } catch { return false; }
    }
    return false;
  }

  /**
   * 에이전트가 이번 턴에 쓸 계정을 정한다. 지난번과 계정이 바뀌었으면 대화 기록 파일을 새 계정 폴더로 복사해 같은 세션을 이어 쓴다.
   * 기록 파일을 못 찾았을 때만 세션을 끊는다(그때는 요약을 넘겨받아 새로 시작).
   * 돌려주는 값: 쓸 환경 변수, 세션을 끊었는지(reset), 계정이 바뀌었는지(changed), 로그인을 기다려야 하는지(blocked — 턴을 시작하면 안 된다).
   */
  bind(agentId: string, accountId: string | null | undefined, allowCodex = false): { env: Record<string, string>; account: AiAccount; reset: boolean; changed: boolean; blocked: boolean } {
    const acc = this.effective(this.resolve(accountId, allowCodex));
    // 로그인이 풀렸고 바꿔 쓸 계정도 없다 → 세션·기록을 건드리지 않고 기다리게 한다
    if (this.isBlocked(acc.id)) return { env: this.env(acc), account: acc, reset: false, changed: false, blocked: true };
    const key = `acct:${agentId}`;
    const prev = this.deps.store.getKv<string | null>(key, null);
    // 처음 보는 에이전트: 예전 세션은 모두 기본 로그인(~/.claude)으로 만든 것
    const was = prev ?? 'default';
    const changed = was !== acc.id;
    let reset = false;
    if (changed) {
      const sid = this.deps.store.getAgent(agentId)?.session_id ?? null;
      const from = this.get(was) ?? { ...DEFAULT_ACCOUNT, id: was };
      if (sid && !this.carrySession(sid, from, acc)) {
        reset = true;
        this.deps.store.updateAgent(agentId, { session_id: null });
      }
    }
    if (prev !== acc.id) this.deps.store.setKv(key, acc.id);
    return { env: this.env(acc), account: acc, reset, changed, blocked: false };
  }

  /** 부작용 없이: 이 선택이 지금 실제로 쓰는 계정(자동·수동 전환 중이면 바뀐 계정). 화면 표시용 */
  current(id: string | null | undefined): AiAccount {
    const acc = this.resolve(id);
    const o = this.overrides()[acc.id];
    return (o && this.get(o.to)) || acc;
  }

  /**
   * 화면 상단 토큰 게이지용: 계정별 사용량 + 조직 총괄·팀(PM)이 지금 쓰는 계정 id.
   * 화면은 보고 있는 곳(총괄 → 그 조직 총괄 계정, 팀 → 그 팀 계정)의 계정을 고른다.
   */
  usageSnap(orgs: { id: string; po_account: string | null }[], teams: { id: string; account: string | null | undefined }[]): AcctUsageSnap {
    const poDefault = this.deps.store.getSettings().poAccount;
    return {
      accounts: this.list().map((a) => {
        const u = this.usages.get(a.id)?.last as UsageView | undefined;
        return { id: a.id, name: a.name, provider: a.provider, plan: u?.plan ?? null, windows: u?.windows ?? [], takenAt: u?.takenAt ?? null, available: !!u?.available, error: u?.error ?? null, loggedIn: u?.login ? u.login.loggedIn : null, method: u?.login?.method ?? null, expiresAt: u?.login?.expiresAt ?? null, loginWaiting: this.logins.get(a.id)?.view.phase === 'waiting', blockedAt: this.blocks()[a.id]?.at ?? null };
      }),
      lead: Object.fromEntries(orgs.map((o) => [o.id, this.current(o.po_account ?? poDefault).id])),
      team: Object.fromEntries(teams.map((t) => [t.id, this.current(t.account).id])),
    };
  }

  /* ---------- 사용량 기준 전환 ---------- */

  /** 가장 많이 쓴 한도 창의 %(5시간·주간 등). 모르면 null */
  peak(id: string): number | null {
    const w = this.usages.get(id)?.last?.windows ?? [];
    return w.length ? Math.max(...w.map((x) => x.pct)) : null;
  }

  private overrides(): Record<string, Override> { return this.deps.store.getKv<Record<string, Override>>(OVERRIDE_KEY, {}); }
  private setOverrides(o: Record<string, Override>): void { this.deps.store.setKv(OVERRIDE_KEY, o); }
  private loggedIn(id: string): boolean { return !!this.usages.get(id)?.last?.login?.loggedIn; }

  /** 기준 아래이고 로그인된 다음 계정(정한 순서 → 나머지) */
  private next(from: string): AiAccount | null {
    const { order, thresholdPct } = this.deps.store.getSettings().accountSwitch;
    const ids = [...order.filter((x) => this.get(x)), ...this.list().map((a) => a.id).filter((x) => !order.includes(x))];
    const provider = this.get(from)?.provider ?? 'claude';
    for (const id of ids) {
      if (id === from || this.get(id)?.provider !== provider) continue;
      const p = this.peak(id);
      if (this.loggedIn(id) && !this.isBlocked(id) && p !== null && p < thresholdPct) return this.get(id);
    }
    return null;
  }

  /**
   * 역할이 고른 계정 → 이번 턴에 실제로 쓸 계정.
   * 돌려쓰기 중(override)이면 그 계정. 원래 계정이 기준 아래로 내려오면(한도 초기화) 돌려쓰기를 풀고 원래 계정으로.
   * 자동 모드면 기준을 넘는 순간 다음 계정으로 돌린다. 알림 모드면 권하기만 한다(사람이 「전환」을 눌러야 함).
   */
  effective(acc: AiAccount): AiAccount {
    const sw = this.deps.store.getSettings().accountSwitch;
    const o = this.overrides();
    const cur = o[acc.id];
    const p = this.peak(acc.id);
    if (cur) {
      if (sw.mode === 'off' || (p !== null && p < sw.thresholdPct && this.usable(acc.id))) {
        delete o[acc.id]; this.setOverrides(o);
        this.deps.notify?.(st('AI 계정 원래대로'), cur.login ? st('{name} 에 다시 로그인되어 원래대로 씁니다.', { name: acc.name }) : st('{name} 사용량이 기준 아래로 내려와 다시 씁니다.', { name: acc.name }));
        this.deps.onChange();
        return acc;
      }
      const use = this.get(cur.to) ?? acc;
      if (!this.isBlocked(use.id)) return use;
      // 돌려쓰던 계정의 로그인이 풀림 → 다른 계정 → 없으면 (많이 썼더라도) 원래 계정
      const other = sw.mode === 'auto' ? this.next(acc.id) : null;
      if (other) { o[acc.id] = { ...cur, to: other.id, at: nowIso() }; this.setOverrides(o); this.deps.onChange(); return other; }
      return this.usable(acc.id) ? acc : use;
    }
    // 로그인이 풀린 계정: 자동 모드면 바로 다음 계정으로(알림은 「로그인 필요」 하나로 이미 갔다), 아니면 기다린다
    if (this.isBlocked(acc.id)) {
      const to = sw.mode === 'auto' ? this.next(acc.id) : null;
      if (!to) return acc;
      o[acc.id] = { to: to.id, at: nowIso(), auto: true, login: true }; this.setOverrides(o);
      this.deps.onChange();
      return to;
    }
    if (p !== null && p < sw.thresholdPct) {
      // 기준 아래로 내려오면 다음에 넘을 때 다시 알릴 수 있게
      const asked = this.deps.store.getKv<Record<string, string>>('acct_asked', {});
      if (asked[acc.id]) { delete asked[acc.id]; this.deps.store.setKv('acct_asked', asked); }
    }
    if (sw.mode === 'off' || p === null || p < sw.thresholdPct) return acc;
    const to = this.next(acc.id);
    if (!to) return acc;
    if (sw.mode === 'auto') {
      o[acc.id] = { to: to.id, at: nowIso(), auto: true }; this.setOverrides(o);
      this.deps.notify?.(st('AI 계정 자동 전환'), st('{name} 사용량 {pct}% → {to} 으로 바꿔 씁니다. 한도가 초기화되면 저절로 돌아옵니다.', { name: acc.name, pct: Math.round(p), to: to.name }));
      this.deps.onChange();
      return to;
    }
    // ask: 계정마다 한 번만 알린다(전환하거나 기준 아래로 내려오면 다시 알릴 수 있음)
    const asked = this.deps.store.getKv<Record<string, string>>('acct_asked', {});
    if (!asked[acc.id]) {
      asked[acc.id] = nowIso(); this.deps.store.setKv('acct_asked', asked);
      this.deps.notify?.(st('AI 계정 전환을 권합니다'), st('{name} 사용량 {pct}% — 설정 › AI 계정에서 「{to} 으로 전환」을 누르면 바꿔 씁니다.', { name: acc.name, pct: Math.round(p), to: to.name }));
      this.deps.onChange();
    }
    return acc;
  }

  /** 사람이 「전환」을 눌렀을 때 · to 를 비우면 다음 계정 */
  switchNow(from: string, to?: string): AiAccount {
    const target = to ? this.get(to) : this.next(from);
    if (!target || target.id === from) throw new Error(st('바꿔 쓸 계정이 없습니다(로그인돼 있고 사용량이 기준 아래인 계정)'));
    if (target.provider !== (this.get(from)?.provider ?? 'claude')) throw new Error(st('Claude 와 Codex 계정끼리는 바꿔 쓸 수 없습니다'));
    const o = this.overrides(); o[from] = { to: target.id, at: nowIso(), auto: false, ...(this.isBlocked(from) ? { login: true } : {}) }; this.setOverrides(o);
    const asked = this.deps.store.getKv<Record<string, string>>('acct_asked', {}); delete asked[from]; this.deps.store.setKv('acct_asked', asked);
    this.deps.onChange();
    return target;
  }

  /** 돌려쓰기를 풀고 원래 계정으로 */
  revert(from: string): void {
    const o = this.overrides(); delete o[from]; this.setOverrides(o);
    this.deps.onChange();
  }

  /**
   * 풀 때가 된 돌려쓰기 정리 — 예전엔 그 계정을 쓰는 곳이 다음에 일할 때만 풀려서, 아무도 안 쓰는 계정 것은 계속 남았다.
   * 로그인이 풀려 사용량을 모르는 계정 것은 남긴다(풀면 로그인 안 된 계정으로 돌아가 일이 멈춘다).
   */
  private pruneOverrides(id: string): void {
    const o = this.overrides();
    const gone = Object.keys(o).filter((from) => !this.get(from) || !this.get(o[from]!.to));
    if (gone.length) { for (const g of gone) delete o[g]; this.setOverrides(o); }
    const acc = o[id] && this.loggedIn(id) ? this.get(id) : null;
    if (acc) this.effective(acc);
  }

  switchView(): AccountSwitchView {
    const sw = this.deps.store.getSettings().accountSwitch;
    const o = this.overrides();
    const overrides = Object.entries(o).map(([from, v]) => ({ from, to: v.to, at: v.at, auto: v.auto }));
    const suggestions: AccountSwitchView['suggestions'] = [];
    if (sw.mode !== 'off') for (const a of this.list()) {
      if (o[a.id]) continue;
      const p = this.peak(a.id);
      const login = this.isBlocked(a.id);
      if (!login && (p === null || p < sw.thresholdPct)) continue;
      const to = this.next(a.id);
      if (to) suggestions.push({ from: a.id, to: to.id, pct: p ?? 0, ...(login ? { login } : {}) });
    }
    return { overrides, suggestions };
  }

  private save(list: AiAccount[]): void {
    this.deps.store.setKv(KEY, list.filter((a) => !BUILTIN.has(a.id)));
  }
}
