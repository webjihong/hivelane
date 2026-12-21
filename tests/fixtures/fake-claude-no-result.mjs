#!/usr/bin/env node
// 가짜 claude CLI(stream-json): 최종 답(end_turn)과 ambient 백그라운드 작업만 내고 result 는 보내지 않는다(멈춤 재현).
// FAKE_MODE=result 면 ambient 작업이 남아 있어도 result 를 보낸다.
import { createInterface } from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sid = 'fake-session';
let started = false;
// 진짜 CLI 처럼 입력이 닫히면 끝낸다(FAKE_STUCK=1 이면 안 끝냄 → 강제 종료 경로)
const rl = createInterface({ input: process.stdin });
rl.on('close', () => { if (!process.env.FAKE_STUCK) process.exit(0); });
rl.on('line', (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.type === 'control_request') { out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }); return; }
  if (m.type === 'user' && !started) {
    started = true;
    out({ type: 'system', subtype: 'init', session_id: sid, tools: [], mcp_servers: [], model: 'x', permissionMode: 'default', apiKeySource: 'none', cwd: process.cwd(), slash_commands: [], output_style: 'default', uuid: '00000000-0000-0000-0000-000000000001' });
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', task_type: 'monitor_ws', description: 'live updates for artifact (auto-armed on publish)', ambient: true }], session_id: sid, uuid: '00000000-0000-0000-0000-000000000002' });
    out({ type: 'assistant', parent_tool_use_id: null, session_id: sid, uuid: '00000000-0000-0000-0000-000000000003', message: { id: 'm1', type: 'message', role: 'assistant', model: 'x', stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: '결론: 최종 답입니다' }] } });
    if (process.env.FAKE_MODE === 'result') out({ type: 'result', subtype: 'success', is_error: false, result: '결론: 최종 답입니다', session_id: sid, total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [], uuid: '00000000-0000-0000-0000-000000000004' });
  }
});
setInterval(() => {}, 1 << 30);
