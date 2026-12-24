/**
 * 총괄이 사용자 터미널에서 명령을 「허락받고」 실행하기(terminal_run).
 * - 바로 실행하지 않고 허락 카드를 띄운다: 어느 터미널·서버(운영 강조)·폴더·명령 전체(비밀값 가림)·이유.
 * - 선택지: 이번만 · 이 작업 동안 이 터미널 모두(위험 제외) · 이 터미널 항상(위험 제외) · 거절. 위험 명령은 매번(「항상」·「이 작업 동안」 없음).
 *   허락 범위는 조직별·터미널별(로컬은 폴더, SSH 는 접속 대상). 운영 서버(SSH)는 「항상」이 기본 비활성(조직 설정 prodAlways 로 풂).
 *   예전 「같은 명령만 항상」 기록(command ≠ '*')도 계속 인정한다.
 * - 슈퍼 권한이면 돈 관련이 아닌 한 자동 — 단 운영 서버(SSH)는 슈퍼 권한이어도 매번(조직 설정 autoProdTerminal 로 풂),
 *   「강제 push·영구 삭제 차단」(safeDestructive)이 켜져 있으면 위험 명령도 매번 묻는다.
 * - 허락되면 그 터미널에 입력 + Enter, 끝 표시(종료 코드)가 나올 때까지 기다려 마지막 출력을 돌려준다(사용자 화면에도 그대로).
 *   비밀번호·y/n 같은 입력을 기다리며 멈추면 「입력 대기 — 사용자가 직접」으로 돌려준다.
 * - 사용자가 그 터미널 입력 줄에 무언가 치는 중이면 실행하지 않는다.
 * - 감사 기록(permit_log kind 'terminal_run') + 총괄 대화 한 줄.
 */
import { randomBytes } from 'node:crypto';
import type { McpApprovalView } from '../shared/types.ts';
import { redactSecrets } from '../shared/stepTitle.ts';
import type { Store } from './store.ts';
import { moneyWhy, superOf } from './teams/superPerm.ts';
import { moneyCommand } from './teams/moneyAct.ts';
import { newId, nowIso, truncate } from './util.ts';
import { bus } from './bus.ts';
import { st } from './i18n.ts';

/** 터미널 쪽에서 필요한 것(TerminalManager 가 채움 · 테스트는 가짜) */
export interface TermHost {
  info(id: string): { id: string; name: string; kind: string; target: string | null; cwd: string; alive: boolean; groupName: string } | null;
  preset(id: string): { id: string; groupId: string; name: string; kind: string; target: string | null; cwd: string; groupName: string } | null;
  open(presetId: string): Promise<string>;
  isTyping(id: string): boolean;
  typeInto(id: string, text: string, enter: boolean): void;
  readText(id: string, lines: number): string;
}

export type RunChoice = 'once' | 'session' | 'tool' | 'deny';
export interface RunRequest { orgId: string; target: string; command: string; reason: string; session: string; timeoutSec?: number; lines?: number; /** 기다리지 않음 — 끝나면 감시 사건 */ detach?: boolean; /** 총괄이 실제로 돈이 드는 명령이라고 알림 → 슈퍼 권한·항상 허락이어도 묻는다 */ money?: boolean }
export interface RunResult { status: 'done' | 'denied' | 'busy' | 'input' | 'timeout' | 'error' | 'detached'; text: string; code?: number | null }

/** 되돌리기 어렵거나 서비스가 멈추는 명령 — 「항상 허락」 불가, 매번 묻는다 */
const DANGER = [
  /\brm\s+(-[a-zA-Z]*[rRf][a-zA-Z]*\s+)+/, // rm -rf · rm -r · rm -f
  /\b(drop\s+(database|schema|table)|truncate(\s+table)?\s+\w|delete\s+from\s+\w+\s*(;|$))/i,
  /\b(reboot|shutdown|halt|poweroff)\b/,
  /\bkill(all)?\s+(-9|-KILL|-SIGKILL)\b/,
  /\b(systemctl|service)\s+(\S+\s+)?(restart|stop|reload|disable|kill)\b|\b(service)\s+\S+\s+(restart|stop)\b/,
  /\bgit\b[^|;&]*\bpush\b[^|;&]*(\s-f\b|--force|--delete|\s:\S)/,
  /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f)/,
  /(^|[^>&2])>(?!>|&|\s*\/dev\/null)\s*[\w./~$]/, // > 로 덮어쓰기(>> · 2>&1 · > /dev/null 제외)
  /\b(mkfs|dd\s+if=|fdisk|parted)\b/,
  /\b(docker|podman)\s+(rm|rmi|system\s+prune|volume\s+rm)\b|\bkubectl\s+(delete|drain|scale)\b/,
  /(deploy|release|publish)[^|;&]*(prod|production|운영)|\b(db:prod|prod:sync)\b|--prod\b/i,
  /\bchmod\s+-R\b|\bchown\s+-R\b/,
];
export const isDangerous = (cmd: string): boolean => DANGER.some((re) => re.test(cmd));
/** 운영 서버로 보이는 대상(이름·주소·그룹 이름) */
export const isProdTarget = (...s: (string | null | undefined)[]): boolean => /(^|[^a-z])(prod|production|live|운영)([^a-z]|$)/i.test(s.filter(Boolean).join(' '));

const GRANTS = (org: string) => `termrun:grants:${org}`;
const PROD_ALWAYS = (org: string) => `termrun:prodAlways:${org}`;
/** command '*' = 이 터미널 모두(위험 제외) · 그 밖은 예전 「같은 명령만」 */
export interface TermGrant { key: string; command: string; by: string; at: string; /** 터미널 이름(설정 화면 표시) */ name?: string; prod?: boolean }
type Grant = TermGrant;
export const ALL = '*';
interface Pending { view: McpApprovalView; req: RunRequest; key: string; name: string; prod: boolean; resolve: (c: RunChoice) => void }

export class TermRun {
  private pending = new Map<string, Pending>();
  private sessions = new Map<string, Set<string>>();
  constructor(private d: {
    store: Store; host: () => TermHost | null;
    /** 총괄 대화에 카드·한 줄 */ chat?: (orgId: string, m: { body: string; tone?: 'warn' | 'good'; links?: { label: string; href: string }[] }) => void;
    /** 휴대폰 알림(사람만 답할 일) */ notify?: (orgId: string, title: string, body: string) => void;
    /** detach 실행을 감시로 등록(감시 id) */ watch?: (orgId: string, label: string, done: Promise<RunResult>) => string;
    sleep?: (ms: number) => Promise<void>; now?: () => number;
  }) {}

  list(orgId?: string): McpApprovalView[] { return [...this.pending.values()].map((p) => p.view).filter((v) => !orgId || v.org_id === orgId); }
  has(id: string): boolean { return this.pending.has(id); }

  /** 사람이 고른 것(카드 단추·묶음 답) — 위험 명령의 「항상」은 「이번만」으로 */
  answer(id: string, choice0: string, by = '사용자'): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    let c: RunChoice = choice0 === 'deny' || choice0 === 'deny_tool' ? 'deny' : choice0 === 'session' ? 'session' : choice0 === 'tool' || choice0 === 'auto' ? 'tool' : 'once';
    if (p.view.cls === 'danger' && c !== 'deny') c = 'once';
    // 운영 서버 「항상」이 막혀 있으면 「이 작업 동안」으로 낮춘다(카드에는 단추가 없지만 묶음·휴대폰 답 대비)
    if (c === 'tool' && !p.view.options?.includes('tool')) c = 'session';
    this.pending.delete(id);
    if (c === 'tool') {
      const g = this.grants(p.req.orgId);
      if (!g.some((x) => x.key === p.key && x.command === ALL)) this.d.store.setKv(GRANTS(p.req.orgId), [...g.filter((x) => x.key !== p.key), { key: p.key, command: ALL, name: p.name, prod: p.prod, by, at: nowIso() }]);
    }
    if (c === 'session') this.sess(p.req.session).add(p.key);
    p.resolve(c);
    bus.changed('mcp');
    return true;
  }

  private sess(k: string): Set<string> { let s = this.sessions.get(k); if (!s) { s = new Set(); this.sessions.set(k, s); if (this.sessions.size > 50) this.sessions.delete(this.sessions.keys().next().value!); } return s; }
  /** 항상 허락 목록(설정 화면·테스트) */
  grants(orgId: string): Grant[] { return this.d.store.getKv<Grant[]>(GRANTS(orgId), []); }
  /** 모든 조직의 항상 허락(설정 › 연결 「허락·자동 승인한 항목」) */
  allGrants(): (Grant & { org_id: string })[] { return this.d.store.listOrgs().flatMap((o) => this.grants(o.id).map((g) => ({ ...g, org_id: o.id }))); }
  revoke(orgId: string, key: string, command: string): boolean { const g = this.grants(orgId); const next = g.filter((x) => !(x.key === key && x.command === command)); this.d.store.setKv(GRANTS(orgId), next); return next.length < g.length; }
  /** 운영 서버(SSH) 터미널에도 「항상 허락」을 쓸 수 있는지(조직별 · 기본 끔) */
  prodAlways(orgId: string): boolean { return this.d.store.getKv<boolean>(PROD_ALWAYS(orgId), false); }
  setProdAlways(orgId: string, on: boolean): void { this.d.store.setKv(PROD_ALWAYS(orgId), on); }
  /** 이 터미널에 허락이 이미 있는가(위험 명령은 늘 아님) */
  private granted(orgId: string, session: string, key: string, cmd: string, prod: boolean): 'always' | 'session' | null {
    if (this.grants(orgId).some((g) => g.key === key && (g.command === cmd || (g.command === ALL && (!prod || this.prodAlways(orgId)))))) return 'always';
    const s = this.sess(session);
    if (s.has(key) || s.has(`${key}\n${cmd}`)) return 'session';
    return null;
  }

  private audit(orgId: string, subject: string, decision: string, by: string, reason: string): void {
    this.d.store.db.prepare('INSERT INTO permit_log (org_id, team_id, kind, subject, decision, by, reason, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
      .run(orgId, '-', 'terminal_run', truncate(redactSecrets(subject), 500), decision, by, truncate(redactSecrets(reason), 500), nowIso());
  }

  /** 허락 → 실행 → 결과. 허락이 안 나면 그 이유를 돌려준다 */
  async run(req: RunRequest, signal?: AbortSignal): Promise<RunResult> {
    const host = this.d.host();
    if (!host) return { status: 'error', text: '터미널 기능이 없습니다.' };
    const cmd = req.command.trim();
    if (!cmd) return { status: 'error', text: '명령이 비었습니다.' };
    if (/[\r\n]/.test(cmd)) return { status: 'error', text: '한 줄 명령만 실행할 수 있습니다(여러 단계는 && 로 잇거나 나눠서 요청).' };
    if (!req.reason?.trim()) return { status: 'error', text: '이유(reason)를 적어야 허락 카드를 띄울 수 있습니다.' };
    // 대상: 열린 터미널 또는 저장된 항목(허락 뒤 연다)
    const open = host.info(req.target);
    const pre = open ? null : host.preset(req.target);
    if (!open && !pre) return { status: 'error', text: `터미널이 없습니다: ${req.target} (terminal_list 로 확인)` };
    if (open && !open.alive) return { status: 'error', text: '끝난 터미널입니다. 새로 열어야 합니다.' };
    const src = open ?? pre!;
    const { kind, target, name, cwd, groupName: group } = src;
    const key = kind === 'ssh' || kind === 'tunnel' ? `ssh:${target}` : `local:${cwd}`;
    const prod = (kind === 'ssh' || kind === 'tunnel') && isProdTarget(name, target, group);
    const danger = isDangerous(cmd);
    const hit = moneyCommand(cmd);
    const money = req.money ? '총괄이 실제로 돈이 드는 명령이라고 알림' : hit && moneyWhy(hit);
    const where = kind === 'ssh' || kind === 'tunnel' ? `SSH ${target}${prod ? ` · ⚠ ${st('운영 서버')}` : ''}` : `${st('로컬')} · ${cwd}`;
    const subject = `${name} (${where}) $ ${cmd}`;

    // 허락: 항상 허락 · 이 작업 동안 · 슈퍼 권한 · 아니면 카드
    let how: string | null = null;
    const sup = superOf(this.d.store, req.orgId);
    const had = danger || req.money ? null : this.granted(req.orgId, req.session, key, cmd, prod);
    if (had) how = had;
    else if (sup && !money && (!prod || sup.autoProdTerminal) && !(danger && sup.safeDestructive)) how = 'super';
    if (!how) {
      const id = newId('tr');
      const view: McpApprovalView = {
        id, org_id: req.orgId, team_id: null, who: 'po', service: 'terminal', label: `${name} · ${where}`, tool: 'terminal_run', cls: danger ? 'danger' : 'write',
        preview: `${redactSecrets(cmd)}\n\n${st('이유')}: ${redactSecrets(req.reason.trim())}${danger ? `\n⚠ ${st('되돌리기 어렵거나 서비스가 멈출 수 있는 명령 — 매번 허락')}` : ''}${money ? `\n⚠ ${st('돈이 오가는 일')}: ${money}` : ''}${pre ? `\n${st('(이 항목은 아직 열려 있지 않음 — 허락하면 새 터미널로 연다)')}` : ''}`,
        created_at: nowIso(), options: danger ? ['once', 'deny'] : prod && !this.prodAlways(req.orgId) ? ['once', 'session', 'deny'] : ['once', 'session', 'tool', 'deny'],
      };
      const choice = await new Promise<RunChoice>((resolve) => {
        this.pending.set(id, { view, req, key, name, prod, resolve });
        signal?.addEventListener('abort', () => { if (this.pending.delete(id)) { bus.changed('mcp'); resolve('deny'); } }, { once: true });
        bus.changed('mcp');
        const opts = view.options!;
        const L: Record<string, string> = { once: st('이번만 실행'), session: st('이 작업 동안 이 터미널 모두 허락(위험 제외)'), tool: st('이 터미널 항상 허락(위험 명령 제외)'), deny: st('거절') };
        this.d.chat?.(req.orgId, { tone: 'warn', body: `${st('총괄이 터미널 「{name}」({where})에서 명령을 실행하려 합니다{danger}. 허락할까요?', { name, where, danger: danger ? st(' (위험 명령)') : '' })}\n\n\`\`\`\n${redactSecrets(cmd)}\n\`\`\`\n${st('이유')}: ${redactSecrets(req.reason.trim())}`, links: opts.map((o) => ({ label: L[o]!, href: `action:mcp:${id}:${o}` })) });
        this.d.notify?.(req.orgId, prod ? st('⚠ 운영 서버 명령 허락 필요') : st('터미널 명령 허락 필요'), `${name} · ${truncate(redactSecrets(cmd), 120)}`);
      });
      if (choice === 'deny') {
        this.audit(req.orgId, subject, 'denied', '사용자', req.reason);
        this.d.chat?.(req.orgId, { tone: 'warn', body: `${st('거절함')} · ${name} · ${truncate(redactSecrets(cmd), 160)}` });
        return { status: 'denied', text: '사용자가 거절했습니다. 다른 방법을 찾거나 사용자에게 직접 실행을 부탁하세요.' };
      }
      how = choice === 'tool' ? 'approved-always' : choice === 'session' ? 'approved-session' : 'approved-once';
    }

    // 실행
    let id = open?.id ?? null;
    try { if (!id) { id = await host.open(pre!.id); await (this.d.sleep ?? sleep)(2500); } } catch (e) { return { status: 'error', text: `터미널을 열지 못했습니다: ${e instanceof Error ? e.message : String(e)}` }; }
    if (host.isTyping(id)) {
      this.audit(req.orgId, subject, `${how}-busy`, how === 'super' ? '슈퍼 권한' : '사용자', '사용자가 입력 중이라 실행 안 함');
      return { status: 'busy', text: '사용자가 그 터미널 입력 줄에 무언가 치는 중이라 실행하지 않았다. 잠시 뒤 다시 요청하거나 사용자에게 물어라.' };
    }
    if (req.detach && this.d.watch) {
      // 기다리지 않음: 실행만 하고 바로 돌려준다 · 끝나면 감시가 결과를 사건으로 보낸다(총괄은 그동안 다른 지시를 받는다)
      const done = this.exec(host, id, cmd, Math.max(req.timeoutSec ?? 3600, 60), req.lines ?? 60).then((r) => {
        this.audit(req.orgId, subject, how!, how === 'super' ? '슈퍼 권한' : how === 'always' || how === 'session' ? '허락 기록' : '사용자', r.status === 'done' ? `exit ${r.code}` : r.status);
        return r;
      });
      const wid = this.d.watch(req.orgId, `${name}: ${truncate(redactSecrets(cmd), 80)}`, done);
      this.d.chat?.(req.orgId, { tone: 'info' as 'good', body: `▶ ${st('총괄 터미널 실행')} · ${name} · \`${truncate(redactSecrets(cmd), 160)}\` → ${st('기다리지 않음 · 끝나면 감시 사건으로')}${viaText(how)}` });
      return { status: 'detached', text: `실행했다(기다리지 않음). 끝나면 감시 사건(${wid})으로 종료 코드·출력이 온다. 지금 턴은 끝내도 된다.` };
    }
    const r = await this.exec(host, id, cmd, req.timeoutSec ?? 120, req.lines ?? 60, signal);
    this.audit(req.orgId, subject, how, how === 'super' ? '슈퍼 권한' : how === 'always' || how === 'session' ? '허락 기록' : '사용자', r.status === 'done' ? `exit ${r.code}` : r.status);
    const res = r.status === 'done' ? `exit ${r.code}` : r.status === 'input' ? st('입력 대기(사용자가 직접)') : r.status === 'timeout' ? st('시간 제한(계속 실행 중)') : r.status === 'busy' ? st('사용자 입력 중이라 안 함') : r.status;
    const via = viaText(how);
    this.d.chat?.(req.orgId, { tone: r.status === 'done' && r.code === 0 ? 'good' : 'warn', body: `▶ ${st('총괄 터미널 실행')} · ${name} · \`${truncate(redactSecrets(cmd), 160)}\` → ${res}${via}` });
    return r;
  }

  /** 입력 + Enter → 끝 표시([hl:<nonce>:<종료 코드>])까지 기다림 · 입력 대기 감지 · 시간 제한 */
  async exec(host: TermHost, id: string, cmd: string, timeoutSec: number, lines: number, signal?: AbortSignal): Promise<RunResult> {
    const nonce = randomBytes(3).toString('hex');
    const tag = `[hl:${nonce}:`;
    // 페이저(less 등)에서 멈추지 않게 이 명령에만 끈다 — 하위 셸이라 사용자 터미널의 셸 상태(환경 변수)는 바뀌지 않는다
    host.typeInto(id, `${withNoPager(cmd)}; printf '\\n${tag}%s]\\n' $?`, true);
    const wait = this.d.sleep ?? sleep;
    const now = this.d.now ?? Date.now;
    const until = now() + Math.max(5, Math.min(timeoutSec, 900)) * 1000;
    let last = ''; let still = now();
    const done = new RegExp(`\\[hl:${nonce}:(\\d+)\\]`);
    for (;;) {
      if (signal?.aborted) return { status: 'error', text: '멈췄습니다.' };
      await wait(500);
      const scr = host.readText(id, 2000);
      const ls = scr.split('\n');
      const echo = ls.map((l, i) => (l.includes(`${tag}%s]`) ? i : -1)).filter((i) => i >= 0).pop() ?? -1;
      const endIdx = ls.findIndex((l, i) => i > echo && done.test(l));
      if (endIdx >= 0) {
        const code = Number(ls[endIdx]!.match(done)![1]);
        const out = ls.slice(echo + 1, endIdx).join('\n').replace(/\n+$/, '');
        return { status: 'done', code, text: `exit ${code}\n${tail(out, lines) || '(출력 없음)'}` };
      }
      if (scr !== last) { last = scr; still = now(); }
      const body = echo >= 0 ? ls.slice(echo + 1).join('\n') : scr;
      const lastLine = body.split('\n').map((x) => x.trim()).filter(Boolean).pop() ?? '';
      // 그래도 페이저에서 멈추면(명령이 자체 페이저를 띄움) q 를 대신 누르지 않고 사용자에게 알린다
      if (now() - still > 3000 && isPagerScreen(lastLine)) {
        return { status: 'input', text: `페이저(less 등)에서 멈췄다 — 사용자가 터미널에서 q 로 닫아야 다음 단계가 이어진다(총괄이 대신 누르지 않음). 마지막 화면:\n${tail(body, 15)}` };
      }
      if (now() - still > 4000 && /(password|passphrase|암호|비밀번호|\(y\/n\)|\[y\/n\]|yes\/no|\(yes\/no|continue\?|계속하시겠|press .*(key|enter)|otp|verification code|인증 ?번호)[^\n]{0,30}$/i.test(lastLine)) {
        return { status: 'input', text: `입력 대기 — 사용자가 직접 입력해야 한다(비밀번호·확인 등). 마지막 화면:\n${tail(body, 15)}` };
      }
      if (now() > until) return { status: 'timeout', text: `시간 제한(${timeoutSec}초)까지 끝나지 않았다 — 터미널에서 계속 실행 중. 지금까지 출력:\n${tail(body, lines)}` };
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 대화 한 줄의 허락 방식 꼬리표 */
const viaText = (how: string | null): string => how === 'super' ? ` · ${st('슈퍼 권한')}` : how === 'always' ? ` · ${st('자동 허락(이 터미널 항상)')}` : how === 'session' ? ` · ${st('자동 허락(이 작업 동안 이 터미널)')}` : '';

/** 이 명령에만 페이저 끄기(aws·git·systemctl·man·psql 등) — ( … ) 하위 셸이라 터미널 셸에는 남지 않는다 */
export const NO_PAGER_ENV = "PAGER=cat GIT_PAGER=cat AWS_PAGER='' SYSTEMD_PAGER='' MANPAGER=cat PSQL_PAGER=cat LESS=-FRX";
export const withNoPager = (cmd: string): string => `( export ${NO_PAGER_ENV}; ${cmd} )`;
/** 페이저 화면의 마지막 줄(less 의 「:」·「(END)」·「lines 1-40」, more 의 「--More--」) */
export const isPagerScreen = (lastLine: string): boolean => /^:$|\(END\)$|^lines \d+-\d+|--More--|^\(press RETURN\)|^Manual page /.test(lastLine.trim());
const tail = (s: string, n: number): string => { const t = s.split('\n').slice(-Math.max(1, Math.min(n, 400))).join('\n'); return redactSecrets(t.length > 8000 ? t.slice(-8000) : t); };
