import { describe, expect, it } from 'vitest';
import type { TurnHandle, TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { flushFallbacks, pendingFallbacks } from '../server/notify/route.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG } from '../server/store.ts';
import type { TeamTools } from '../server/teams/tools.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import type { PoTools } from '../server/po/agent.ts';
import { makeRepo, testEnv } from './helpers.ts';

/** 「지시한 쪽이 알린다」 — 팀 알림·총괄 알림 라우팅 */
const until = async (f: () => boolean, ms = 8000) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 30)); };
type TeamScript = (spec: TurnSpec) => Partial<TurnResult> | void;

function world(o: { withPo?: boolean; poSay?: string; team?: TeamScript } = {}) {
  const { cfg, store } = testEnv();
  const repo = makeRepo();
  const project = store.insertProject({ name: 'demo', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-dev' });
  const poPrompts: string[] = [];
  let poHook: ((spec: TurnSpec) => void) | null = null;
  const team: TeamScript = o.team ?? ((spec) => { (spec.toolsImpl as TeamTools).report('done', '**결론: 끝냈습니다.**'); });
  const runner: TurnRunner = {
    async runTurn(spec: TurnSpec, _h: TurnHandle): Promise<TurnResult> {
      const base = { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
      if (!spec.team) { poPrompts.push(spec.prompt); poHook?.(spec); return { ...base, text: o.poSay ?? '**결론: 팀이 끝냈습니다.**' }; }
      return { ...base, ...(team(spec) ?? {}) };
    },
  };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier });
  const hub = o.withPo ? new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier }) : null;
  const standing = orch.createStanding({ org_id: DEFAULT_ORG, name: 'ops', project_id: project.id, template_id: 'tpl-ops', brief: '유지보수' });
  const propose = () => store.insertProposal({ project_id: project.id, title: '더하기 고치기', instruction: 'x', brief: 'x', template_id: 'tpl-dev', roles: store.getTemplate('tpl-dev')!.roles, priority: 'normal', budget_usd: null, note: '' });
  const titles = () => notifier.sent.map((n) => n.title);
  const pmSaid = () => store.teamDetail(standing.id)!.messages.filter((m) => m.from_label === 'PM').length;
  /** 직속 팀에 지시하고 PM 이 말(보고·질문)할 때까지 기다린다 */
  const tell = async (text: string, actor: 'user' | 'po') => { const n = pmSaid(); orch.message(standing.id, text, actor); await until(() => pmSaid() > n); await orch.idle(); };
  return { cfg, store, orch, hub, notifier, standing, propose, titles, poPrompts, tell, setPoHook: (f: (spec: TurnSpec) => void) => { poHook = f; } };
}
const MIN = 60_000;

describe('알림 라우팅 — 지시한 쪽이 알린다', () => {
  it('총괄이 맡긴 일(직속 팀)의 답: 팀 알림 없음 · 총괄 알림(결론 + 팀 화면 링크) · 대신 알림 취소', async () => {
    const w = world({ withPo: true });
    w.orch.message(w.standing.id, '버그 고쳐', 'po');
    await until(() => w.titles().includes('총괄 · 팀 답변 전달'));
    expect(w.titles()).not.toContain('ops 답변');
    const lead = w.notifier.sent.find((n) => n.title === '총괄 · 팀 답변 전달')!;
    expect(lead.body).toContain('결론');
    expect(lead.url).toContain(`#team-${w.standing.id}`);
    expect(pendingFallbacks(w.store)).toHaveLength(0);
  });

  it('총괄이 맡긴 업무 팀의 완료: 「업무 완료 · 종료 확인」 팀 알림 없이 총괄 알림만', async () => {
    const w = world({ withPo: true });
    const team = w.orch.createFromProposal(w.propose().id);
    await w.orch.start(team.id); await w.orch.idle();
    await until(() => w.titles().includes('총괄 · 팀 답변 전달'));
    expect(w.titles()).not.toContain('업무 완료 · 종료 확인');
    expect(w.titles().filter((t) => t.startsWith('총괄'))).toHaveLength(1);
  });

  it('사용자가 팀 채널에서 직접 시킨 일: 팀 알림만(총괄 알림 없음)', async () => {
    const w = world({ withPo: true });
    await w.tell('로그 봐 줘', 'user');
    await new Promise((r) => setTimeout(r, 200));
    expect(w.titles()).toContain('ops 답변');
    expect(w.titles().some((t) => t.startsWith('총괄'))).toBe(false);
    expect(pendingFallbacks(w.store)).toHaveLength(0);
  });

  it('섞이면 마지막에 지시한 쪽: 총괄 지시 뒤 사용자가 지시하면 팀 알림', async () => {
    const w = world();
    await w.tell('먼저 총괄 지시', 'po');
    expect(w.titles()).not.toContain('ops 답변');
    await w.tell('이번엔 사용자 지시', 'user');
    expect(w.titles()).toContain('ops 답변');
  });

  it('사람만 답할 것(예산 상한·명령 승인): 팀 알림(그 카드로) · 총괄은 알리지 않고 지시서에 「이미 알림 받았다」', async () => {
    const w = world({ withPo: true, poSay: '-', team: () => ({ ok: false, subtype: 'error_max_budget_usd' }) });
    const team = w.orch.createFromProposal(w.propose().id);
    await w.orch.start(team.id); await w.orch.idle();
    expect(w.notifier.sent.find((n) => n.title === '예산 상한 도달')?.url).toBe(`/#team-${team.id}`);
    await until(() => w.poPrompts.some((p) => p.includes('사람만 답함')));
    expect(w.poPrompts.find((p) => p.includes('사람만 답함'))).toContain('이건 사용자가 이미 알림 받았다');
    expect(w.titles().some((t) => t.startsWith('총괄'))).toBe(false);
  });

  it('임시 권한 요청도 팀 알림 · 총괄 사건에 사람만 답함 표시', async () => {
    const w = world({ withPo: true, poSay: '-', team: (spec) => { (spec.toolsImpl as TeamTools).requestTools(['WebFetch'], '문서 확인'); } });
    await w.tell('배포해', 'po');
    expect(w.titles()).toContain('사람 확인 필요');
    await until(() => w.poPrompts.some((p) => p.includes('사람만 답함')));
    expect(w.titles().some((t) => t.startsWith('총괄'))).toBe(false);
  });

  it('실패·멈춤은 총괄 알림만(팀 알림 없음)', async () => {
    const w = world({ team: (spec) => { (spec.toolsImpl as TeamTools).report('failed', '빌드가 깨짐'); } });
    const team = w.orch.createFromProposal(w.propose().id);
    await w.orch.start(team.id); await w.orch.idle();
    expect(w.titles()).toContain('총괄 · 업무 실패');
    expect(w.titles()).not.toContain('업무 실패');
    await w.orch.pause(w.standing.id, 'engine-soft', 'CPU 높음');
    expect(w.titles()).toContain('총괄 · 팀 일시정지');
    expect(w.titles()).not.toContain('팀 일시정지');
    expect(pendingFallbacks(w.store)).toHaveLength(0);
  });

  it('대신 알림: 총괄이 정해진 시간(기본 5분) 안에 전하지 않으면 팀 알림을 대신 보낸다 · 시간은 설정으로', async () => {
    const w = world(); // 총괄 없음 → 총괄이 전하지 못함
    await w.tell('버그 고쳐', 'po');
    expect(w.titles()).not.toContain('ops 답변');
    const at = pendingFallbacks(w.store)[0]!.at;
    expect(flushFallbacks(w.store, w.notifier, at + 4 * MIN)).toBe(0);
    expect(flushFallbacks(w.store, w.notifier, at + 5 * MIN)).toBe(1);
    expect(w.titles()).toContain('ops 답변');
    expect(pendingFallbacks(w.store)).toHaveLength(0);
    // 설정한 시간으로
    w.store.saveSettings({ leadNotifyFallbackMin: 1 });
    await w.tell('하나 더', 'po');
    const at2 = pendingFallbacks(w.store)[0]!.at;
    expect(flushFallbacks(w.store, w.notifier, at2 + MIN)).toBe(1);
  });

  it('설정 「총괄이 맡긴 일의 팀 알림」을 켜면 팀 알림도 바로(대신 알림 대기 없음)', async () => {
    const w = world();
    expect(w.store.getSettings().leadWorkTeamNotify).toBe(false); // 기본 끔
    w.store.saveSettings({ leadWorkTeamNotify: true });
    await w.tell('버그 고쳐', 'po');
    expect(w.titles()).toContain('ops 답변');
    expect(pendingFallbacks(w.store)).toHaveLength(0);
  });
});

describe('조직 간 회신 알림', () => {
  it('다른 조직 요청의 결과는 요청 원 조직 총괄 알림 하나만(이 조직 총괄·팀 알림 없음)', async () => {
    const { cfg, store } = testEnv();
    const repo = makeRepo();
    const b = store.insertOrg({ name: 'Hivelane' });
    const project = store.insertProject({ name: 'hivelane', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-ops', org_id: b.id });
    let teamId = '';
    const runner: TurnRunner = {
      async runTurn(spec: TurnSpec): Promise<TurnResult> {
        const base = { ok: true, subtype: 'success', text: '**결론: 반영했습니다.**', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
        if (!spec.team) {
          if (spec.prompt.includes('[다른 조직에서 전달]')) (spec.toolsImpl as PoTools).sendToTeam(teamId, '고쳐 줘');
          return base;
        }
        (spec.toolsImpl as TeamTools).report('done', '고쳤습니다');
        return base;
      },
    };
    const notifier = new NullNotifier();
    const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier });
    new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
    teamId = orch.createStanding({ org_id: b.id, name: 'hiveline', project_id: project.id, template_id: 'tpl-ops', brief: '유지보수' }).id;
    store.addPoEvent('forward', null, { from: DEFAULT_ORG, from_name: '렌시스', message: '고쳐 주세요' }, b.id);
    const def = store.getOrg(DEFAULT_ORG)!.name;
    await until(() => notifier.sent.some((n) => n.title.startsWith(`[${def}]`) && n.title.includes('팀 답변 전달')));
    await new Promise((r) => setTimeout(r, 300));
    const titles = notifier.sent.map((n) => n.title);
    expect(titles).not.toContain('hiveline 답변');
    expect(titles.filter((t) => t.startsWith('[Hivelane]') && t.includes('팀 답변 전달'))).toHaveLength(0);
    expect(titles.filter((t) => t.includes('팀 답변 전달'))).toHaveLength(1);
    expect(pendingFallbacks(store)).toHaveLength(0);
  });
});

describe('화면 표시도 「지시한 쪽이 알린다」(안 읽음·지금 볼 것)', () => {
  const view = (w: ReturnType<typeof world>, id: string) => w.store.teamView(w.store.getTeam(id)!);
  it('총괄이 맡긴 일의 답은 팀 안 읽음으로 세지 않고, 사용자가 직접 시킨 일은 센다', async () => {
    const w = world();
    await w.tell('총괄이 맡김', 'po');
    expect(view(w, w.standing.id).unread).toBe(0);
    expect(view(w, w.standing.id).lead_quiet).toBe(true);
    expect(w.store.unreadDigest().items.filter((i) => i.kind === 'team')).toHaveLength(0);
    // 기록에는 남아 있다
    expect(w.store.teamDetail(w.standing.id)!.messages.some((m) => m.from_label === 'PM' && m.kind === 'report')).toBe(true);
    await w.tell('사용자가 직접', 'user');
    expect(view(w, w.standing.id).unread).toBe(1);
    expect(view(w, w.standing.id).lead_quiet).toBe(false);
  });

  it('총괄이 맡긴 업무 팀의 종료 확인 대기·실패는 「지금 볼 것」·배지에 안 올림 · 사람만 답할 질문은 올림', async () => {
    const { asks, dotOf, leadQuiet, nowCount } = await import('../web/src/chan.ts');
    const w = world();
    const team = w.orch.createFromProposal(w.propose().id);
    await w.orch.start(team.id); await w.orch.idle();
    const v = view(w, team.id);
    expect(JSON.parse(w.store.getTeam(team.id)!.question!).kind).toBe('close');
    expect(leadQuiet(v)).toBe(true);
    expect(asks(v)).toBe(false);
    expect(dotOf(v)).toBe('idle');
    const snap = { teams: [v], proposals: [], poUnread: 0 } as never;
    expect(nowCount(snap)).toEqual({ need: 0, news: 0 });
    // 사람만 답할 질문(예산)은 그대로
    w.store.updateTeam(team.id, { question: JSON.stringify({ text: '예산', options: ['+50%'], kind: 'budget' }) });
    const v2 = view(w, team.id);
    expect(asks(v2)).toBe(true);
    expect(nowCount({ teams: [v2], proposals: [], poUnread: 0 } as never).need).toBe(1);
  });

  it('「총괄 대신 알림」이 나가면 그 팀은 화면에도 표시 · 읽으면 다시 조용히 · 설정을 켜면 예전처럼', async () => {
    const w = world();
    await w.tell('총괄이 맡김', 'po');
    expect(view(w, w.standing.id).unread).toBe(0);
    const at = pendingFallbacks(w.store)[0]!.at;
    flushFallbacks(w.store, w.notifier, at + 5 * MIN);
    expect(view(w, w.standing.id).unread).toBe(1);
    expect(view(w, w.standing.id).lead_quiet).toBe(false);
    w.store.markTeamSeen(w.standing.id);
    expect(view(w, w.standing.id).lead_quiet).toBe(true);
    w.store.saveSettings({ leadWorkTeamNotify: true });
    await w.tell('또 총괄이 맡김', 'po');
    expect(view(w, w.standing.id).unread).toBe(1);
    expect(view(w, w.standing.id).lead_quiet).toBe(false);
  });
});

describe('총괄이 맡긴 일 — 중간에 사람 답이 끼어도 완료 사건은 총괄에게 1회', () => {
  const run = async (first: (t: TeamTools) => void, answer: string) => {
    let n = 0;
    const w = world({ team: (spec) => { const t = spec.toolsImpl as TeamTools; if (n++ === 0) first(t); else t.report('done', '**결론: 설계안 완성**'); } });
    await w.tell('설계안 만들어 보고', 'po');
    expect(w.store.getTeam(w.standing.id)!.question).not.toBeNull();
    w.orch.answer(w.standing.id, answer);
    await until(() => w.store.pendingPoEvents().some((e) => e.team_id === w.standing.id && e.type === 'team_reply'));
    await w.orch.idle();
    const evs = w.store.pendingPoEvents().filter((e) => e.team_id === w.standing.id && e.type === 'team_reply');
    expect(evs).toHaveLength(1);
    expect(JSON.parse(evs[0]!.payload).asked).toContain('설계안 만들어 보고'); // 「승인」이 아니라 원래 지시
    const rep = w.store.teamDetail(w.standing.id)!.messages.filter((m) => m.from_label === 'PM' && m.kind === 'report').at(-1)!;
    expect(rep.to_label).toBe('PO');
    expect(w.store.askerFrom(w.standing.id)).toBe('PO');
    expect(w.store.teamView(w.store.getTeam(w.standing.id)!).unread).toBe(1); // 질문(사람 확인)만 · 완료 보고는 총괄이 전하므로 안 셈
  };
  it('임시 권한 요청 → 사용자 「승인」', () => run((t) => t.requestTools(['WebSearch', 'WebFetch'], '출처 확인'), '승인'));
  it('사람 확인 질문 → 사용자 답', () => run((t) => t.askHuman('A안·B안 중 무엇으로?', ['A', 'B']), 'B'));
  it('사용자가 팀 채널에 새 지시를 쓰면 그때부터는 사용자 일', async () => {
    const w = world();
    await w.tell('총괄 지시', 'po');
    await w.tell('사용자 새 지시', 'user');
    expect(w.store.askerFrom(w.standing.id)).toBe('사용자');
  });
});
