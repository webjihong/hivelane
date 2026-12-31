import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NullNotifier } from '../server/notify/index.ts';
import { checksOf, PrWatcher } from '../server/projects/prs.ts';
import { makeRepo, testEnv } from './helpers.ts';

describe('PR 목록', () => {
  it('검사 상태 요약', () => {
    expect(checksOf(null)).toBe('none');
    expect(checksOf([{ conclusion: 'SUCCESS' }, { state: 'SUCCESS' }])).toBe('pass');
    expect(checksOf([{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: null }])).toBe('pending');
    expect(checksOf([{ conclusion: 'FAILURE' }, { status: 'IN_PROGRESS' }])).toBe('fail');
  });
  it('gh 로 읽어 열린 것 먼저, 오래 닫힌 것 제외, 팀 브랜치로 팀 연결, 팀 PR 새로 생기면 알림', async () => {
    const { cfg, store } = testEnv();
    const repo = makeRepo();
    store.insertProject({ name: 'app', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: null });
    const team = store.insertTeam({ task_id: null, project_id: null, name: '전담', managed_by: 'user', lifetime: 'standing', state: 'idle' });
    store.updateTeam(team.id, { branch: 'fix/rbac' });
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const data: { v: Record<string, unknown>[] } = { v: [
      { number: 3, title: '오래 전 병합', url: 'https://g/3', state: 'MERGED', isDraft: false, headRefName: 'x', baseRefName: 'dev', author: { login: 'a' }, createdAt: old, updatedAt: old, mergedAt: old, reviewDecision: null, statusCheckRollup: [] },
      { number: 2, title: '다른 사람 PR', url: 'https://g/2', state: 'OPEN', isDraft: true, headRefName: 'feat', baseRefName: 'dev', author: { login: 'b' }, createdAt: now, updatedAt: now, mergedAt: null, reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [{ conclusion: 'SUCCESS' }] },
    ] };
    const fake = join(cfg.home, 'gh');
    const write = () => { writeFileSync(join(cfg.home, 'prs.json'), JSON.stringify(data.v)); };
    write();
    writeFileSync(fake, `#!/bin/sh\ncat "${join(cfg.home, 'prs.json')}"\n`); chmodSync(fake, 0o755);
    const notifier = new NullNotifier();
    const w = new PrWatcher({ store, notifier, gh: fake });
    await w.refresh();
    expect(w.prs.map((p) => p.number)).toEqual([2]);
    expect(w.prs[0]).toMatchObject({ draft: true, checks: 'pass', review: 'REVIEW_REQUIRED', team_id: null, project_name: 'app' });
    data.v.push({ number: 4, title: 'RBAC 우회 차단', url: 'https://g/4', state: 'OPEN', isDraft: false, headRefName: 'fix/rbac', baseRefName: 'prod', author: { login: 'me' }, createdAt: now, updatedAt: now, mergedAt: null, reviewDecision: null, statusCheckRollup: [] });
    write();
    await w.refresh();
    expect(w.prs.find((p) => p.number === 4)!.team_id).toBe(team.id);
    expect(notifier.sent.map((n) => n.title)).toEqual(['새 PR · app #4']);
    expect(notifier.sent[0]!.url).toBe('https://g/4');
  });
});

describe('기록에 남은 PR 주소로 팀 찾기', () => {
  it('예전 방식(전체 훑기)과 같은 팀 · 못 찾았다가 나중에 생긴 기록도 이어지고 · 두 번째부터는 새 기록만 본다', async () => {
    const { cfg, store } = testEnv();
    store.insertProject({ name: 'app', path: makeRepo(), base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: null });
    const mk = (name: string) => store.insertTeam({ task_id: null, project_id: null, name, managed_by: 'user', lifetime: 'standing', state: 'idle' }).id;
    const [a, b, c] = [mk('가'), mk('나'), mk('다')] as [string, string, string];
    const url = (n: number) => `https://github.com/acme/shop/pull/${n}`;
    const now = new Date().toISOString();
    const file = join(cfg.home, 'prs.json');
    const write = (ns: number[]) => writeFileSync(file, JSON.stringify(ns.map((n) => ({ number: n, title: `t${n}`, url: url(n), state: 'OPEN', isDraft: false, headRefName: `h${n}`, baseRefName: 'main', author: null, createdAt: now, updatedAt: now, mergedAt: null, reviewDecision: null, statusCheckRollup: [] }))));
    const gh = join(cfg.home, 'gh'); writeFileSync(gh, `#!/bin/sh\ncat "${file}"\n`); chmodSync(gh, 0o755);
    const ev = (team: string | null, body: string) => store.db.prepare("INSERT INTO agent_events (agent_id, team_id, kind, body, created_at) VALUES ('x', ?, 'text', ?, ?)").run(team, body, now);
    const say = (team: string, body: string) => store.addMessage({ team_id: team, from_label: 'PM', to_label: '사용자', kind: 'report', body });
    /** 고치기 전 방식 그대로 */
    const like = (n: number) => { for (const t of ['agent_events', 'messages']) { const r = store.db.prepare(`SELECT team_id FROM ${t} WHERE team_id IS NOT NULL AND body LIKE ? ORDER BY id DESC LIMIT 1`).get(`%${url(n)}%`) as { team_id: string } | undefined; if (r) return r.team_id; } return null; };
    const w = new PrWatcher({ store, notifier: new NullNotifier(), gh });
    const nums = [11, 12, 13, 14, 15];
    const check = async (ns = nums) => { write(ns); await w.refresh(); for (const n of ns) expect(w.prs.find((p) => p.number === n)!.team_id, `#${n}`).toBe(like(n)); };
    ev(a, `만들었다 ${url(11)} 끝`); ev(b, `다시 ${url(11)}`); ev(null, url(12)); say(c, `PR: ${url(12)}`); say(a, url(13)); ev(b, `HTTPS://GitHub.com/acme/shop/pull/13`); ev(c, `${url(141)} 은 다른 번호`);
    await check();
    expect(w.prs.map((p) => [p.number, p.team_id]).sort()).toEqual([[11, b], [12, c], [13, b], [14, c], [15, null]].sort());
    // 나중에 생긴 기록 · 새로 생긴 PR
    say(a, `뒤늦게 ${url(15)}`); ev(c, `이어서 ${url(11)}`); ev(a, url(16));
    await check([...nums, 16]);
    expect(w.prs.find((p) => p.number === 15)!.team_id).toBe(a);
    ev(b, url(15)); await check([...nums, 16]);
    // 이미 본 기록은 다시 훑지 않는다: 옛 기록을 지워도 찾은 팀은 그대로
    store.db.exec('DELETE FROM agent_events'); await w.refresh();
    expect(w.prs.find((p) => p.number === 11)!.team_id).toBe(c);
  });
});

describe('PR 검사 목록', () => {
  it('검사 하나하나 상태와 링크', async () => {
    const { checkListOf } = await import('../server/projects/prs.ts');
    expect(checkListOf([
      { name: 'test', workflowName: 'CI', conclusion: 'SUCCESS', detailsUrl: 'https://x/1' },
      { name: 'lint', workflowName: 'CI', status: 'IN_PROGRESS', conclusion: null },
      { context: 'vercel', state: 'FAILURE', targetUrl: 'https://v' },
      { name: 'deploy', conclusion: 'SKIPPED' },
    ])).toEqual([
      { name: 'CI / test', state: 'pass', url: 'https://x/1' },
      { name: 'CI / lint', state: 'pending', url: null },
      { name: 'vercel', state: 'fail', url: 'https://v' },
      { name: 'deploy', state: 'skip', url: null },
    ]);
  });
});
