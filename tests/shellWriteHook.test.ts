/** 실제 실행 훅(AgentRunner 의 PreToolUse)까지: 폴더 밖 쓰기 거부 → 승인 → 그 명령만 1번 실행 */
import { homedir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { testEnv } from './helpers.ts';

type Hook = (i: unknown, id: string, o: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>;
let hook: Hook | null = null;
vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({
  ...(await orig<object>()),
  query: ({ options }: { options: { hooks: { PreToolUse: { hooks: Hook[] }[] } } }) => {
    hook = options.hooks.PreToolUse[0]!.hooks[0]!;
    const g = (async function* () { await new Promise((r) => setTimeout(r, 300)); yield { type: 'result', subtype: 'success', result: 'x', session_id: 's', total_cost_usd: 0, usage: {}, is_error: false }; })();
    return Object.assign(g, { interrupt: async () => {}, stopTask: async () => {}, close: () => {} });
  },
}));

it('거부 → 승인된 뒤 허용 1번 → 다시 거부 · 시험 코드 글자는 통과', async () => {
  const { AgentRunner, TurnHandle } = await import('../server/agents/runner.ts');
  const { HeavySlots } = await import('../server/po/slots.ts');
  const { store } = testEnv();
  const agent = store.insertAgent({ team_id: null, role_key: 'po', role_name: '총괄', model: 'opus', run_mode: 'session', system_prompt: '', allowed_tools: [] });
  const runner = new AgentRunner({ store, slots: new HeavySlots(1), pathToClaude: '/usr/bin/true' });
  const ok = new Set<string>(); const denied: string[] = [];
  const cwd = '/w/repo';
  const spec = { agent, team: null, prompt: 'x', cwd, systemAppend: '', allowedTools: ['Bash'], writableRoots: [cwd], blockedPatterns: ['npm\\s+publish'], approval: { patterns: [], take: (c: string) => ok.delete(c), denied: (c: string) => { denied.push(c); } } };
  const done = runner.runTurn(spec as unknown as Parameters<typeof runner.runTurn>[0], new TurnHandle());
  for (let i = 0; i < 100 && !hook; i++) await new Promise((r) => setTimeout(r, 5));
  let n = 0;
  const run = async (command: string) => (await hook!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, tool_use_id: `t${++n}` }, `t${n}`, { signal: new AbortController().signal })).hookSpecificOutput;
  const cmd = `cp a ${homedir()}/x`;
  const first = await run(cmd);
  expect(first?.permissionDecision).toBe('deny');
  expect(first?.permissionDecisionReason).toMatch(/cp 의 쓰기 대상[\s\S]*request_approval/);
  expect(denied).toEqual([cmd]);
  ok.add(cmd);
  expect((await run(cmd))?.permissionDecision).toBe('allow');
  expect((await run(cmd))?.permissionDecision).toBe('deny');
  ok.add('npm publish > /etc/x');
  expect((await run('npm publish > /etc/x'))?.permissionDecision).toBe('deny'); // 막힌 패턴은 승인이 있어도 안 됨
  expect((await run("node - <<'E'\nx.filter(e=>/[.]js/.test(e))\nE"))?.permissionDecision).not.toBe('deny');
  await done;
});
