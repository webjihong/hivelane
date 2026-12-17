/** 총괄 terminal_run — 허락/거절/항상 허락 · 위험 명령 매번 · 운영 서버 · 슈퍼 권한 · 입력 중 · 출력 수집 · 대화형 감지 · 감사 기록 */
import { describe, expect, it } from 'vitest';
import { TermRun, isDangerous, isPagerScreen, isProdTarget, withNoPager, type TermHost } from '../server/termRun.ts';
import { setSuper } from '../server/teams/superPerm.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { testEnv } from './helpers.ts';

/** 가짜 터미널: 입력한 줄을 화면에 찍고, 끝 표시 printf 를 흉내 낸다 */
function fakeHost(o: { kind?: string; target?: string | null; name?: string; typing?: boolean; out?: string; code?: number; hang?: string } = {}) {
  const typed: string[] = [];
  let screen = '➜  ~ ';
  const host: TermHost = {
    info: (id) => (id === 'term-1' ? { id, name: o.name ?? 'api', kind: o.kind ?? 'local', target: o.target ?? null, cwd: '/srv/app', alive: true, groupName: 'demo' } : null),
    preset: (id) => (id === 'tp-prod' ? { id, groupId: 'g1', name: 'prod-web', kind: 'ssh', target: 'deploy@prod-web-1', cwd: '/', groupName: '운영' } : null),
    open: async () => 'term-1',
    isTyping: () => !!o.typing,
    typeInto: (_id, text, enter) => {
      typed.push(text + (enter ? '⏎' : ''));
      const m = text.match(/^(.*); printf '\\n(\[hl:[0-9a-f]+:)%s\]\\n' \$\?$/);
      screen += `${text}\n`;
      if (m) screen += o.hang ? `${o.hang}` : `${o.out ?? 'ok'}\n${m[2]}${o.code ?? 0}]\n➜  ~ `;
    },
    readText: () => screen,
  };
  return { host, typed, screen: () => screen };
}

function setup(h: ReturnType<typeof fakeHost>) {
  const { store } = testEnv();
  const chats: { body: string; links?: { label: string; href: string }[] }[] = [];
  const notes: string[] = [];
  let t = 0;
  const tr = new TermRun({ store, host: () => h.host, chat: (_o, m) => void chats.push(m), notify: (_o, title) => void notes.push(title), sleep: async () => { t += 500; }, now: () => t });
  const logs = () => store.db.prepare("SELECT subject, decision, by, reason FROM permit_log WHERE kind = 'terminal_run' ORDER BY id").all() as { subject: string; decision: string; by: string; reason: string }[];
  return { store, tr, chats, notes, logs };
}
const req = (command: string, extra: Partial<Parameters<TermRun['run']>[0]> = {}) => ({ orgId: DEFAULT_ORG, target: 'term-1', command, reason: '서비스 다시 띄우기', session: 's1', ...extra });
/** 카드가 뜰 때까지 기다렸다가 고른다 */
async function answerNext(tr: TermRun, choice: string) { for (let i = 0; i < 50 && !tr.list().length; i++) await new Promise((r) => setTimeout(r, 1)); const v = tr.list()[0]!; tr.answer(v.id, choice); return v; }

describe('위험 명령·운영 서버 판정', () => {
  it('위험: rm -rf · DB drop/truncate · reboot · kill -9 · 서비스 재시작 · 강제 push · > 덮어쓰기 · 운영 배포', () => {
    for (const c of ['rm -rf build', 'psql -c "DROP TABLE x"', 'sudo reboot', 'kill -9 123', 'sudo systemctl restart nginx', 'service nginx stop', 'git push --force origin main', 'echo x > /etc/hosts', 'npm run deploy:prod', 'kubectl delete pod a'])
      expect(isDangerous(c), c).toBe(true);
    for (const c of ['ls -la', 'npm test', 'echo hi >> log.txt', 'make 2>&1 | tail', 'cat a > /dev/null', 'git push origin feature', 'systemctl status nginx'])
      expect(isDangerous(c), c).toBe(false);
  });
  it('운영 서버: 이름·주소·그룹에 prod/production/live/운영', () => {
    expect(isProdTarget('web', 'deploy@prod-web-1')).toBe(true);
    expect(isProdTarget('api', 'u@staging-1', '운영')).toBe(true);
    expect(isProdTarget('api', 'u@product-db')).toBe(false);
  });
});

describe('허락 → 실행 → 결과', () => {
  it('이번만: 카드(터미널·폴더·명령·이유·선택지) → 입력+Enter → 종료 코드·출력 · 감사 기록 · 대화 한 줄', async () => {
    const h = fakeHost({ out: 'restarted\nall good', code: 0 });
    const { tr, chats, notes, logs } = setup(h);
    const p = tr.run(req('pm2 restart api'));
    const v = await answerNext(tr, 'once');
    expect(v.label).toContain('api');
    expect(v.label).toContain('/srv/app');
    expect(v.preview).toContain('pm2 restart api');
    expect(v.preview).toContain('서비스 다시 띄우기');
    expect(v.options).toEqual(['once', 'session', 'tool', 'deny']);
    expect(chats[0]!.links!.map((l) => l.href)).toContain(`action:mcp:${v.id}:once`);
    expect(notes).toEqual(['터미널 명령 허락 필요']);
    const r = await p;
    expect(r).toMatchObject({ status: 'done', code: 0 });
    expect(r.text).toContain('restarted\nall good');
    expect(h.typed[0]).toMatch(/^\( export PAGER=cat .*AWS_PAGER='' .*; pm2 restart api \); printf .*⏎$/);
    expect(logs()).toEqual([expect.objectContaining({ decision: 'approved-once', by: '사용자', reason: 'exit 0' })]);
    expect(chats.at(-1)!.body).toContain('exit 0');
  });
  it('거절: 실행 안 함 · 기록', async () => {
    const h = fakeHost();
    const { tr, logs } = setup(h);
    const p = tr.run(req('pm2 restart api'));
    await answerNext(tr, 'deny');
    expect((await p).status).toBe('denied');
    expect(h.typed).toEqual([]);
    expect(logs()[0]!.decision).toBe('denied');
  });
  it('항상 허락: 같은 터미널(폴더)·같은 명령은 다음부터 묻지 않음 · 다른 명령은 다시 묻는다', async () => {
    const h = fakeHost();
    const { tr, logs } = setup(h);
    const p1 = tr.run(req('pm2 restart api'));
    await answerNext(tr, 'tool');
    await p1;
    expect((await tr.run(req('pm2 restart api', { session: 's2' }))).status).toBe('done');
    expect(logs().map((l) => l.decision)).toEqual(['approved-always', 'always']);
    const p3 = tr.run(req('pm2 restart worker'));
    expect((await answerNext(tr, 'deny')).preview).toContain('worker');
    await p3;
  });
  it('이 작업 동안: 같은 작업(세션)에서만 다시 안 묻는다', async () => {
    const h = fakeHost();
    const { tr } = setup(h);
    const p1 = tr.run(req('npm run build'));
    await answerNext(tr, 'session');
    await p1;
    expect((await tr.run(req('npm run build'))).status).toBe('done');
    const p3 = tr.run(req('npm run build', { session: 's-other' }));
    await answerNext(tr, 'deny');
    expect((await p3).status).toBe('denied');
  });
  it('위험 명령: 선택지에 「항상」·「이 작업 동안」 없음 · 「항상」을 보내도 이번만', async () => {
    const h = fakeHost();
    const { tr, logs } = setup(h);
    const p = tr.run(req('sudo systemctl restart nginx'));
    const v = await answerNext(tr, 'tool');
    expect(v.cls).toBe('danger');
    expect(v.options).toEqual(['once', 'deny']);
    await p;
    expect(logs()[0]!.decision).toBe('approved-once');
    const p2 = tr.run(req('sudo systemctl restart nginx'));
    await answerNext(tr, 'deny');
    expect((await p2).status).toBe('denied');
  });
});

describe('슈퍼 권한', () => {
  it('켜면 돈 아닌 명령은 자동 · 위험 명령은 「되돌리기 어려운 삭제 차단」 켜져 있으면 매번 · 돈은 늘 사람', async () => {
    const h = fakeHost();
    const { store, tr, logs } = setup(h);
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    expect((await tr.run(req('pm2 restart api'))).status).toBe('done');
    expect(logs()[0]).toMatchObject({ decision: 'super', by: '슈퍼 권한' });
    const p = tr.run(req('rm -rf dist'));
    await answerNext(tr, 'deny');
    await p;
    const p2 = tr.run(req('stripe payouts create --amount 100'));
    await answerNext(tr, 'deny');
    await p2;
    setSuper(store, DEFAULT_ORG, { on: true, safeDestructive: false, by: 't' });
    expect((await tr.run(req('rm -rf dist'))).status).toBe('done');
  });
  it('운영 서버(SSH)는 슈퍼 권한이어도 매번(설정으로 풀면 자동) · 알림에 운영 강조', async () => {
    const h = fakeHost({ kind: 'ssh', target: 'deploy@prod-web-1', name: 'web' });
    const { store, tr, notes } = setup(h);
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    const p = tr.run(req('pm2 restart api'));
    const v = await answerNext(tr, 'once');
    expect(v.label).toContain('운영 서버');
    expect(notes[0]).toContain('운영 서버');
    await p;
    setSuper(store, DEFAULT_ORG, { on: true, autoProdTerminal: true, by: 't' });
    expect((await tr.run(req('pm2 restart api'))).status).toBe('done');
  });
});

describe('실행 중 상황', () => {
  it('사용자가 입력 중이면 실행하지 않는다', async () => {
    const h = fakeHost({ typing: true });
    const { store, tr } = setup(h);
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    const r = await tr.run(req('npm test'));
    expect(r.status).toBe('busy');
    expect(h.typed).toEqual([]);
  });
  it('비밀번호를 묻고 멈추면 「입력 대기 — 사용자가 직접」', async () => {
    const h = fakeHost({ hang: '[sudo] password for deploy: ' });
    const { store, tr } = setup(h);
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    const r = await tr.run(req('sudo apt-get update'));
    expect(r.status).toBe('input');
    expect(r.text).toContain('password');
  });
  it('페이저 끄기는 이 명령에만(하위 셸) · 그래도 페이저에서 멈추면 q 를 대신 누르지 않고 알림', async () => {
    expect(withNoPager('aws ecs list-services')).toBe("( export PAGER=cat GIT_PAGER=cat AWS_PAGER='' SYSTEMD_PAGER='' MANPAGER=cat PSQL_PAGER=cat LESS=-FRX; aws ecs list-services )");
    for (const l of [':', '(END)', 'lines 1-40', '--More--(12%)']) expect(isPagerScreen(l), l).toBe(true);
    expect(isPagerScreen('➜  ~ ')).toBe(false);
    const h = fakeHost({ hang: '{ "services": [\n:' });
    const { store, tr } = setup(h);
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    const r = await tr.run(req('aws ecs list-services'));
    expect(r.status).toBe('input');
    expect(r.text).toContain('페이저');
    expect(h.typed.some((x) => x === 'q' || x === 'q⏎')).toBe(false);
  });
  it('끝나지 않으면 시간 제한 · 실패 종료 코드도 돌려준다', async () => {
    const h = fakeHost({ hang: 'building...\n' });
    const { store, tr } = setup(h);
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    expect((await tr.run(req('npm run build', { timeoutSec: 10 }))).status).toBe('timeout');
    const h2 = fakeHost({ out: 'Error: boom', code: 2 });
    const s2 = setup(h2);
    setSuper(s2.store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    expect(await s2.tr.run(req('npm test'))).toMatchObject({ status: 'done', code: 2 });
  });
  it('저장된 SSH 항목이면 허락 뒤 터미널을 연다 · 한 줄 명령·이유 필수 · 비밀값 가림', async () => {
    const h = fakeHost();
    const { tr, logs } = setup(h);
    const p = tr.run(req('curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123" https://x', { target: 'tp-prod' }));
    const v = await answerNext(tr, 'once');
    expect(v.preview).toContain('Bearer ***');
    expect(v.preview).toContain('새 터미널');
    await p;
    expect(logs()[0]!.subject).not.toContain('abcdefghijklmnop');
    expect((await tr.run(req('a\nb'))).status).toBe('error');
    expect((await tr.run(req('ls', { reason: ' ' }))).status).toBe('error');
    expect((await tr.run(req('ls', { target: 'nope' }))).status).toBe('error');
  });
});
