/** 감시(watch) — gh run·PR 검사·ECS 안정 판정 · 끝나면 총괄 사건 · 시간 제한 · 재시작 · terminal_run detach */
import { describe, expect, it } from 'vitest';
import { DEFAULT_ORG } from '../server/store.ts';
import { TermRun, type TermHost } from '../server/termRun.ts';
import { setSuper } from '../server/teams/superPerm.ts';
import { probe, Watcher } from '../server/watch.ts';
import { testEnv } from './helpers.ts';

const ok = (out: unknown) => ({ code: 0, out: typeof out === 'string' ? out : JSON.stringify(out), err: '' });

describe('판정', () => {
  it('gh_run: 진행 중이면 null · 끝나면 결론·실패 잡/단계·실패 로그 끝부분', async () => {
    let status = 'in_progress';
    const exec = async (_c: string, a: string[]) => (a.includes('--log-failed') ? ok('step1\nError: build-site failed\n') : ok({ status, conclusion: status === 'completed' ? 'failure' : '', name: 'Deploy PROD', url: 'https://gh/run/1', headBranch: 'prod', jobs: [{ name: 'build-site', conclusion: 'failure', steps: [{ name: 'next build', conclusion: 'failure' }] }, { name: 'api', conclusion: 'success' }] }));
    expect(await probe({ kind: 'gh_run', label: 'x', repo: 'o/r', run_id: '1' }, exec)).toBeNull();
    status = 'completed';
    const r = (await probe({ kind: 'gh_run', label: 'x', repo: 'o/r', run_id: '1' }, exec))!;
    expect(r.status).toBe('failure');
    expect(r.summary).toContain('실패 잡: build-site');
    expect(r.summary).toContain('next build');
    expect(r.summary).toContain('Error: build-site failed');
  });
  it('gh_pr: 대기 중 검사가 있으면 null · 다 끝나면 실패 목록', async () => {
    const pend = async () => ok([{ name: 'jest', state: 'IN_PROGRESS', bucket: 'pending', link: 'l' }]);
    expect(await probe({ kind: 'gh_pr', label: 'x', repo: 'o/r', pr: '57' }, pend)).toBeNull();
    const done = async () => ok([{ name: 'jest 1/4', state: 'FAILURE', bucket: 'fail', link: 'https://l' }, { name: 'lint', state: 'SUCCESS', bucket: 'pass', link: 'l' }]);
    expect(await probe({ kind: 'gh_pr', label: 'x', repo: 'o/r', pr: '57' }, done)).toMatchObject({ status: 'failure', summary: expect.stringContaining('jest 1/4') });
  });
  it('ecs: 배포 하나·running=desired·COMPLETED 면 안정 · FAILED 면 실패 · 아니면 null', async () => {
    const svc = (deps: unknown[], run = 2) => async () => ok({ services: [{ runningCount: run, desiredCount: 2, deployments: deps }] });
    const spec = { kind: 'ecs' as const, label: 'api', cluster: 'prod', service: 'api' };
    expect(await probe(spec, svc([{ rolloutState: 'IN_PROGRESS', runningCount: 1, desiredCount: 2, taskDefinition: 'td/api:9' }, { rolloutState: 'COMPLETED', runningCount: 1, desiredCount: 2, taskDefinition: 'td/api:8' }], 2))).toBeNull();
    expect(await probe(spec, svc([{ rolloutState: 'COMPLETED', runningCount: 2, desiredCount: 2, taskDefinition: 'arn/td/api:9' }]))).toMatchObject({ status: 'success', summary: expect.stringContaining('api:9') });
    expect(await probe(spec, svc([{ rolloutState: 'FAILED', rolloutStateReason: 'tasks failed to start', runningCount: 0, desiredCount: 2, taskDefinition: 'td' }]))).toMatchObject({ status: 'failure' });
  });
});

describe('감시 흐름', () => {
  it('등록 → 확인 → 끝나면 총괄 사건(감시 끝) · 목록 · 취소', async () => {
    const { store } = testEnv();
    let done = false;
    const w = new Watcher({ store, intervalMs: 1_000_000, exec: async () => ok({ status: done ? 'completed' : 'queued', conclusion: done ? 'success' : '', name: 'CI', url: 'u', headBranch: 'dev', jobs: [] }) });
    const v = w.add(DEFAULT_ORG, { kind: 'gh_run', label: '#57 CI', repo: 'o/r', run_id: '9' });
    await w.check(v.id);
    expect(w.list(DEFAULT_ORG)[0]).toMatchObject({ status: 'running' });
    done = true;
    await w.check(v.id);
    expect(w.list(DEFAULT_ORG)[0]).toMatchObject({ status: 'success' });
    const ev = store.pendingPoEvents(DEFAULT_ORG).find((e) => e.type === 'watch')!;
    expect(JSON.parse(ev.payload)).toMatchObject({ label: '#57 CI', status: 'success' });
    const v2 = w.add(DEFAULT_ORG, { kind: 'ecs', label: 'api', cluster: 'c', service: 's' });
    expect(w.cancel(DEFAULT_ORG, v2.id)).toBe(true);
    expect(w.cancel(DEFAULT_ORG, v2.id)).toBe(false);
    expect(() => w.add(DEFAULT_ORG, { kind: 'gh_run', label: 'x' })).toThrow();
    w.stop();
  });
  it('시간 제한 · 재시작하면 터미널 감시는 「알 수 없음」으로 끝냄', async () => {
    const { store } = testEnv();
    let t = Date.parse('2026-12-17T00:00:00Z');
    const w = new Watcher({ store, intervalMs: 1_000_000, now: () => t, exec: async () => ok({ status: 'queued', jobs: [] }) });
    const v = w.add(DEFAULT_ORG, { kind: 'gh_run', label: 'x', repo: 'o/r', run_id: '1', timeout_min: 1 });
    t += 2 * 60_000;
    await w.check(v.id);
    expect(w.list(DEFAULT_ORG)[0]!.status).toBe('timeout');
    w.add(DEFAULT_ORG, { kind: 'terminal', label: 'deploy.sh' });
    w.stop();
    const again = new Watcher({ store, intervalMs: 1_000_000 });
    expect(again.list(DEFAULT_ORG).find((x) => x.kind === 'terminal')!.status).toBe('unknown');
    again.stop();
  });
  it('terminal_run detach: 허락 → 실행 → 바로 돌려줌 → 끝나면 감시 사건(종료 코드·출력)', async () => {
    const { store } = testEnv();
    let screen = '➜ ';
    let finish!: () => void;
    const host: TermHost = {
      info: (id) => ({ id, name: 'prod-deploy', kind: 'local', target: null, cwd: '/srv', alive: true, groupName: 'g' }),
      preset: () => null, open: async () => 't', isTyping: () => false, readText: () => screen,
      typeInto: (_id, text) => { const m = text.match(/(\[hl:[0-9a-f]+:)%s\]/); screen += `${text}\n`; finish = () => { screen += `deployed\n${m![1]}0]\n`; }; },
    };
    const w = new Watcher({ store, intervalMs: 1_000_000 });
    const tr = new TermRun({ store, host: () => host, sleep: async () => { await new Promise((r) => setTimeout(r, 2)); }, watch: (orgId, label, done) => { const v = w.add(orgId, { kind: 'terminal', label }); w.attach(v.id, done); return v.id; } });
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    const r = await tr.run({ orgId: DEFAULT_ORG, target: 't', command: './deploy.sh', reason: '배포', session: 's', detach: true });
    expect(r.status).toBe('detached');
    expect(w.list(DEFAULT_ORG)[0]).toMatchObject({ kind: 'terminal', status: 'running' });
    finish();
    for (let i = 0; i < 100 && w.list(DEFAULT_ORG)[0]!.status === 'running'; i++) await new Promise((r2) => setTimeout(r2, 10));
    expect(w.list(DEFAULT_ORG)[0]).toMatchObject({ status: 'success', summary: expect.stringContaining('deployed') });
    expect(store.pendingPoEvents(DEFAULT_ORG).some((e) => e.type === 'watch')).toBe(true);
    w.stop();
  });
});
