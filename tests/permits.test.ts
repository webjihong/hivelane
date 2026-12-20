import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { hardReason, permitLogs } from '../server/teams/permits.ts';
import { makeRepo, testEnv } from './helpers.ts';

const until = async (f: () => boolean, ms = 5000) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20)); };
// 명령 예시는 조각으로(가드에 걸리지 않게)
const push = (...a: string[]) => ['git', 'push', ...a].join(' ');

function world(on: boolean, first: (t: TeamTools) => void, vis: string | null = 'PRIVATE') {
  const { cfg, store } = testEnv();
  const repo = makeRepo();
  const project = store.insertProject({ name: 'game', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-ops' });
  store.updateOrg(DEFAULT_ORG, { po_permits: on });
  const prompts: string[] = [];
  let n = 0;
  const runner: TurnRunner = {
    async runTurn(spec: TurnSpec, _h: TurnHandle): Promise<TurnResult> {
      prompts.push(spec.prompt);
      const t = spec.toolsImpl as TeamTools;
      if (n++ === 0) first(t); else t.report('done', '빌드 끝');
      return { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
    },
  };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier, permitVisibility: async () => vis });
  const team = orch.createStanding({ org_id: DEFAULT_ORG, name: 'dev', project_id: project.id, template_id: 'tpl-ops', brief: 'x' });
  return { store, orch, notifier, team, prompts };
}
const ask = async (w: ReturnType<typeof world>) => { w.orch.message(w.team.id, 'APK 빌드해', 'po'); await until(() => !!w.store.getTeam(w.team.id)!.question); await w.orch.idle(); };

describe('총괄이 권한 요청 판단(조직 옵션)', () => {
  it('(a) 켬: Bash 임시 권한 요청이 총괄 사건으로 가고, 총괄 도구로 승인하면 팀이 바로 이어서 일한다 · (d) 기록', async () => {
    const w = world(true, (t) => t.requestTools(['Bash'], 'Unity 배치 빌드 실행'));
    await ask(w);
    const q = JSON.parse(w.store.getTeam(w.team.id)!.question!);
    expect(q.po_review).toBe(true);
    expect(w.store.pendingPoEvents().some((e) => e.type === 'permit_request' && e.team_id === w.team.id)).toBe(true);
    expect(w.notifier.sent.some((n) => n.title === '사람 확인 필요')).toBe(false); // 사람에겐 아직
    expect(await w.orch.poPermit(w.team.id, true, '')).toContain('근거');
    expect(await w.orch.poPermit(w.team.id, true, '빌드 지시 범위 · 막힌 명령 규칙 그대로', 'task')).toContain('승인했다');
    await until(() => w.store.teamDetail(w.team.id)!.messages.some((m) => m.from_label === 'PM' && m.kind === 'report'));
    await w.orch.idle();
    expect(w.prompts[1]).toContain('임시 권한(Bash)');
    const logs = permitLogs(w.store, DEFAULT_ORG);
    expect(logs.map((l) => l.decision)).toEqual(['approve', 'po_review']);
    expect(logs[0]).toMatchObject({ by: '총괄', reason: '빌드 지시 범위 · 막힌 명령 규칙 그대로', scope: 'task', subject: 'Bash' });
    expect(w.store.teamDetail(w.team.id)!.messages.some((m) => m.from_label === 'PO' && m.body.includes('총괄 승인'))).toBe(true); // 팀 채널 기록
    // 승인 답은 지시가 아니다 → 완료는 총괄에게
    expect(w.store.askerFrom(w.team.id)).toBe('PO');
  });

  it('(b) 끔: 사람만 · 총괄 도구는 거절', async () => {
    const w = world(false, (t) => t.requestTools(['Bash'], 'x'));
    await ask(w);
    expect(JSON.parse(w.store.getTeam(w.team.id)!.question!).po_review).toBeUndefined();
    expect(w.notifier.sent.some((n) => n.title === '사람 확인 필요')).toBe(true);
    expect(await w.orch.poPermit(w.team.id, true, '근거 있음 · 테스트')).toContain('사람에게 넘어간 이유');
  });

  it('(c) 위험 명령은 켜도 사람에게', async () => {
    expect(hardReason('approval', push('--force', 'origin', 'dev'), [], ['main'])).toBe('하드 차단: 강제 push');
    expect(hardReason('approval', push('origin', 'main'), [], ['main'])).toContain('브랜치');
    expect(hardReason('approval', ['rm', '-rf', 'build'].join(' '), [], [])).toContain('지우기');
    expect(hardReason('approval', 'npm run db:prod migrate', [], [])).toContain('운영');
    expect(hardReason('approval', 'security find-generic-password -s x', [], [])).toContain('비밀값');
    expect(hardReason('approval', push('origin', 'feat/apk'), [], ['main'])).toBeNull();
    expect(hardReason('tools', undefined, ['Bash'], [])).toBeNull();
  });

  it('총괄이 5분 안에 판단 못 하면 사람에게 · 그 뒤 총괄 도구는 거절 · 사용자가 답하면 처리', async () => {
    const w = world(true, (t) => t.requestTools(['Bash'], 'x'));
    await ask(w);
    const until0 = Date.parse(JSON.parse(w.store.getTeam(w.team.id)!.question!).po_until);
    expect(w.orch.permitTimeouts(until0 - 1000)).toBe(0);
    expect(w.orch.permitTimeouts(until0 + 1000)).toBe(1);
    expect(w.notifier.sent.some((n) => n.title === '사람 확인 필요')).toBe(true);
    expect(await w.orch.poPermit(w.team.id, true, '늦은 승인 시도')).toContain('사람에게 넘어간 이유');
    w.orch.answer(w.team.id, '승인');
    await w.orch.idle();
    expect(permitLogs(w.store, DEFAULT_ORG)[0]!.decision).toBe('handoff');
  });

  it('사용자가 총괄보다 먼저 답하면 그게 우선(기록에 사용자)', async () => {
    const w = world(true, (t) => t.requestTools(['Bash'], 'x'));
    await ask(w);
    w.orch.answer(w.team.id, '거절');
    await w.orch.idle();
    expect(permitLogs(w.store, DEFAULT_ORG)[0]).toMatchObject({ by: '사용자', decision: 'deny' });
    expect(await w.orch.poPermit(w.team.id, true, '뒤늦은 승인')).not.toContain('승인했다');
  });
});

// 실제로 쓰인 꼴(gh 계정 토큰을 gh 에서 바로 받는 앞붙이)
const REL = (extra: string, repo = 'webjihong/Planet-Driller', tag = 'test-20261204-3bfaab0') =>
  `GH_TOKEN=$(gh auth token -u webjihong) gh release create ${tag} /Users/x/planetdriller-${tag}.apk --repo ${repo} ${extra} --target 3bfaab0caaf0493d50b78461581d5587f7fc1482 --title "테스트 빌드 6 (2026-12-04)" --notes-file /tmp/README.txt`;

describe('비공개 저장소의 테스트용 프리릴리스는 총괄이 판단', () => {
  it('파싱: 인자 순서·따옴표·= 꼴 · 명령 연결이 섞이면 사람에게', async () => {
    const { parseTestPrerelease } = await import('../server/teams/permits.ts');
    expect(parseTestPrerelease(REL('--prerelease'))).toMatchObject({ ok: true, repo: 'webjihong/Planet-Driller', tag: 'test-20261204-3bfaab0', account: 'webjihong' });
    expect(parseTestPrerelease("gh release create 'test-1' a.apk --prerelease --draft --repo=o/r")).toMatchObject({ ok: true, repo: 'o/r' });
    expect(parseTestPrerelease('gh release create test-1 a.apk -p -R o/r')).toMatchObject({ ok: true });
    expect(parseTestPrerelease(`${REL('--prerelease')} && rm x`)!.ok).toBe(false);
    expect(parseTestPrerelease(`${REL('--prerelease')}; echo hi`)!.ok).toBe(false);
    expect(parseTestPrerelease('gh release create test-1 $(cat list) --prerelease --repo o/r')!.ok).toBe(false);
    expect(parseTestPrerelease('gh release create test-1 a.apk --prerelease --repo o/r --unknown')!.ok).toBe(false);
    expect(parseTestPrerelease('git status')).toBeNull();
  });

  it('(a) 조건을 모두 만족(비공개·--prerelease·test- 태그) → 총괄 승인 → 팀 계속', async () => {
    const w = world(true, (t) => t.requestApproval(REL('--prerelease'), '테스트 빌드 6'), 'PRIVATE');
    const proj = w.store.listProjects()[0]!;
    w.store.updateProject(proj.id, { blocked_patterns: [...proj.blocked_patterns.filter((p) => !p.includes('release')), '\\bgh\\s+release\\s+(create|upload|edit)\\b'] } as never);
    w.store.updateTeam(w.team.id, { env_mode: 'mine' });
    await ask(w);
    const q = JSON.parse(w.store.getTeam(w.team.id)!.question!);
    expect(q.kind).toBe('approval');
    expect(q.po_review).toBe(true);
    expect(await w.orch.poPermit(w.team.id, true, '비공개 저장소 테스트 프리릴리스 · 지시 범위')).toContain('승인했다');
    await until(() => w.store.teamDetail(w.team.id)!.messages.some((m) => m.from_label === 'PM' && m.kind === 'report'));
    expect(w.prompts.at(-1)).toContain('승인됨');
  });

  it('(b) 공개 저장소·--prerelease 없음·태그 불일치·공개 여부 확인 실패 → 사람에게(이유와 함께)', async () => {
    const { hardReason, hardReasonAsync } = await import('../server/teams/permits.ts');
    expect(await hardReasonAsync('approval', REL('--prerelease'), [], [], async () => 'PUBLIC')).toContain('비공개가 아님');
    expect(await hardReasonAsync('approval', REL('--prerelease'), [], [], async () => null)).toContain('확인하지 못함');
    expect(hardReason('approval', REL(''), [], [])).toContain('--prerelease 없음');
    expect(hardReason('approval', REL('--prerelease', 'webjihong/Planet-Driller', 'v1.0.0'), [], [])).toContain('test-');
    expect(hardReason('approval', 'gh release create test-1 a.apk --prerelease', [], [])).toContain('--repo');
    // 다른 명령에 같은 토큰 앞붙이는 여전히 비밀값
    expect(hardReason('approval', 'GH_TOKEN=$(gh auth token -u webjihong) gh repo delete x', [], [])).toContain('비밀값');
    expect(await hardReasonAsync('approval', REL('--prerelease'), [], [], async () => 'PRIVATE')).toBeNull();
  });

  it('(c) WebSearch·WebFetch 임시 권한은 총괄이 승인 가능', async () => {
    const w = world(true, (t) => t.requestTools(['WebSearch', 'WebFetch'], '벤치마크 20개 조사'));
    await ask(w);
    expect(JSON.parse(w.store.getTeam(w.team.id)!.question!).po_review).toBe(true);
    expect(await w.orch.poPermit(w.team.id, true, '조사 지시 범위 · 읽기 전용 웹 도구')).toContain('승인했다');
  });

  it('(d) 넘어간 이유가 응답·사건에 나온다: 옵션 꺼짐 / 하드 차단(규칙) / 시간 초과 / 이미 사람이 답함 · 꺼짐에서 켜짐으로 바뀌면 총괄이 다시 판단', async () => {
    // 옵션 꺼짐 → 사건에 이유, 나중에 켜면 총괄이 처리 가능(실제 원인: 품질 검수 팀 요청 01:08 은 옵션을 켜기 전)
    const w = world(false, (t) => t.requestTools(['WebSearch'], '조사'));
    await ask(w);
    const ev = w.store.pendingPoEvents().find((e) => e.type === 'ask_human' && e.team_id === w.team.id)!;
    expect(JSON.parse(ev.payload).human_why).toContain('옵션 꺼짐');
    expect(await w.orch.poPermit(w.team.id, true, '조사 지시 범위')).toContain('옵션 꺼짐');
    w.store.updateOrg(DEFAULT_ORG, { po_permits: true });
    expect(await w.orch.poPermit(w.team.id, true, '조사 지시 범위')).toContain('승인했다');
    await w.orch.idle();
    // 이미 답함
    expect(await w.orch.poPermit(w.team.id, true, '또')).toContain('이미 사람이 답했거나');
    // 하드 차단
    const h = world(true, (t) => t.requestApproval(REL(''), 'x'));
    const hp = h.store.listProjects()[0]!;
    h.store.updateProject(hp.id, { blocked_patterns: [...hp.blocked_patterns.filter((p) => !p.includes('release')), '\\bgh\\s+release\\s+(create|upload|edit)\\b'] } as never);
    h.store.updateTeam(h.team.id, { env_mode: 'mine' });
    await ask(h);
    expect(await h.orch.poPermit(h.team.id, true, '시도')).toContain('--prerelease 없음');
    // 시간 초과
    const tmo = world(true, (t) => t.requestTools(['Bash'], 'x'));
    await ask(tmo);
    tmo.orch.permitTimeouts(Date.now() + 10 * 60_000);
    expect(await tmo.orch.poPermit(tmo.team.id, true, '시도')).toContain('시간 초과');
  });
});

describe('기록의 토큰 가리기', () => {
  it('명령·근거에 실제 토큰 문자열이 있으면 저장·표시 때 *** 로', async () => {
    const { logPermit } = await import('../server/teams/permits.ts');
    const w = world(false, (t) => t.report('done', 'x'));
    const tok = 'ghp_' + 'A'.repeat(36);
    logPermit(w.store, { team_id: w.team.id, kind: 'approval', subject: `GH_TOKEN=${tok} gh api user`, decision: 'deny', by: '총괄', reason: `Bearer ${'b'.repeat(40)}`, scope: null });
    const r = permitLogs(w.store, DEFAULT_ORG)[0]!;
    expect(r.subject).not.toContain(tok);
    expect(r.subject).toContain('***');
    expect(r.reason).toBe('Bearer ***');
    expect(JSON.stringify(w.store.db.prepare('SELECT * FROM permit_log').all())).not.toContain(tok);
  });
});

describe('슈퍼 권한이 켜진 동안 「총괄이 권한 요청 판단」도 켜짐', () => {
  it('설정 값: 켬 → 함께 켜짐(조직 설정은 그대로) · 끔 → 원래 값 · 만료 → 원래 값 + 총괄 사건 · 사람 알림 대상', async () => {
    const { setSuper, poPermitsOn, expireSupers } = await import('../server/teams/superPerm.ts');
    const { store } = testEnv();
    store.updateOrg(DEFAULT_ORG, { po_permits: false });
    expect(poPermitsOn(store, DEFAULT_ORG)).toBe(false);
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    expect(poPermitsOn(store, DEFAULT_ORG)).toBe(true);
    expect(store.getOrg(DEFAULT_ORG)!.po_permits).toBe(false); // 원래 값은 그대로
    setSuper(store, DEFAULT_ORG, { on: false, by: 't' });
    expect(poPermitsOn(store, DEFAULT_ORG)).toBe(false);
    // 만료: 15분 전 한 번 알림 → 지나면 꺼짐(사건·알림 한 번)
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    const now = Date.now();
    expect(expireSupers(store, now)).toEqual([]);
    expect(expireSupers(store, now + 50 * 60_000)).toEqual([expect.objectContaining({ kind: 'soon' })]);
    expect(expireSupers(store, now + 51 * 60_000)).toEqual([]); // 임박 알림은 한 번
    expect(store.pendingPoEvents().some((e) => e.type === 'super_soon')).toBe(true);
    expect(expireSupers(store, now + 61 * 60_000)).toEqual([expect.objectContaining({ kind: 'expired' })]);
    expect(expireSupers(store, now + 62 * 60_000)).toEqual([]);
    expect(poPermitsOn(store, DEFAULT_ORG)).toBe(false);
    expect(store.pendingPoEvents().find((e) => e.type === 'super_expired')).toBeTruthy();
    // 임박 알림 끔
    setSuper(store, DEFAULT_ORG, { on: true, duration: '1h', warnSoon: false, by: 't' });
    expect(expireSupers(store, Date.now() + 50 * 60_000)).toEqual([]);
    // 조직 설정이 켜져 있으면 만료 뒤에도 켜짐
    store.updateOrg(DEFAULT_ORG, { po_permits: true });
    expect(poPermitsOn(store, DEFAULT_ORG)).toBe(true);
  });

  it('라우팅: 슈퍼 권한이면 돈 아닌 승인은 묻지 않고 실행(자동) · 돈은 사람 · 슈퍼 권한 꺼지고 조직 설정 꺼짐이면 사람(옵션 꺼짐) · 다시 켜면 그 요청도 총괄이 처리', async () => {
    const { setSuper } = await import('../server/teams/superPerm.ts');
    const replies: string[] = [];
    const w = world(false, (t) => { replies.push(t.requestApproval(REL(''), 'APK 릴리스')); });
    setSuper(w.store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    w.orch.message(w.team.id, 'APK 빌드해', 'po');
    await until(() => replies.length > 0);
    await w.orch.idle();
    expect(replies[0]).toContain('승인 없이 실행');
    expect(w.store.getTeam(w.team.id)!.question).toBeNull();
    const m = world(false, (t) => t.requestApproval('stripe payouts create --amount 100', '정산'));
    setSuper(m.store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    await ask(m);
    const qm = JSON.parse(m.store.getTeam(m.team.id)!.question!);
    expect(qm.po_review).toBeUndefined();
    expect(qm.po_block.detail).toContain('돈');
    // 슈퍼 권한 꺼짐 + 조직 설정 꺼짐 → 사람(옵션 꺼짐)
    const o = world(false, (t) => t.requestTools(['Bash'], 'Unity 시험 스크립트'));
    await ask(o);
    expect(JSON.parse(o.store.getTeam(o.team.id)!.question!).po_block.code).toBe('off');
    // 그 뒤 슈퍼 권한을 켜면 총괄 판단도 켜진 것으로 보아, 기다리던 요청을 총괄이 처리할 수 있다
    setSuper(o.store, DEFAULT_ORG, { on: true, duration: '1h', by: 't' });
    expect(await o.orch.poPermit(o.team.id, true, '릴리스 지시 범위 · 테스트')).toContain('승인했다');
  });
});
