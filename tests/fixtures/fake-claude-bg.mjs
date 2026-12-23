#!/usr/bin/env node
// 가짜 claude CLI(stream-json) — 뒤에서 도는 작업(run_in_background) 시나리오. 실제 CLI 를 실측한 신호 순서를 따른다.
// 메시지 안의 낱말로 움직인다:
//  FOREVER[개수] = 끝나지 않는 명령(셸 + 자식 sleep)을 켜고 답한다     SHORT:<ms> = <ms> 뒤 끝나는 명령을 켜고 답한다
//  AMBIENT      = ambient 작업만 켜고 답한다                          TOOLWAKE   = 완료 알림 차례에서 Bash 를 한 번 쓴다(훅에 물음)
//  SLOW:<ms>    = 답하기까지 걸리는 시간                              MERGE      = 이 메시지를 완료 알림 차례에 합쳐 답한다(결과 1개)
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sid = 'fake-bg-session';
let n = 0; let hookId = null; let toolwake = false; let closed = false; let stopNow = null;
const uuid = () => `00000000-0000-0000-0000-${String(++n).padStart(12, '0')}`;
const base = () => ({ session_id: sid, uuid: uuid() });
const tasks = new Map();
const asks = new Map();
const queue = [];
let busy = false;
const wait = (ms) => new Promise((r) => { const t = setTimeout(r, ms); stopNow = () => { clearTimeout(t); r('stop'); }; });
const changed = () => out({ type: 'system', subtype: 'background_tasks_changed', tasks: [...tasks].map(([id, t]) => ({ task_id: id, task_type: 'local_bash', description: t.desc, ...(t.ambient ? { ambient: true } : {}) })), ...base() });
const init = () => out({ type: 'system', subtype: 'init', tools: ['Bash'], mcp_servers: [], model: 'x', permissionMode: 'default', apiKeySource: 'none', cwd: process.cwd(), slash_commands: [], output_style: 'default', ...base() });
const assistant = (stop, content) => out({ type: 'assistant', parent_tool_use_id: null, message: { id: `m${n}`, type: 'message', role: 'assistant', model: 'x', stop_reason: stop, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }, content }, ...base() });
const result = (text, origin, err) => out({ type: 'result', subtype: err ?? 'success', is_error: !!err, ...(err ? { errors: ['중단'] } : { result: text }), total_cost_usd: 0, num_turns: 1, duration_ms: 1, duration_api_ms: 1, usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {}, permission_denials: [], ...(origin ? { origin: { kind: origin } } : {}), ...base() });

function startTask(cmd, args, desc, onExit) {
  const id = `b${++n}`; const use = `toolu_${id}`;
  assistant('tool_use', [{ type: 'tool_use', id: use, name: 'Bash', input: { command: desc, run_in_background: true } }]);
  const child = spawn(cmd, args, { stdio: 'ignore' });
  tasks.set(id, { desc, child, use });
  changed();
  out({ type: 'system', subtype: 'task_started', task_id: id, tool_use_id: use, description: desc, ...base() });
  out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: use, content: 'running in background' }] }, ...base() });
  child.on('exit', () => { if (!tasks.delete(id)) return; changed(); onExit(id); });
}
const finished = (id) => { out({ type: 'system', subtype: 'task_notification', task_id: id, status: 'completed', summary: 'done', output_file: '', ...base() }); queue.push({ notif: id }); void pump(); };

async function hook(command) {
  const request_id = `h${++n}`; const use = `toolu_h${n}`;
  assistant('tool_use', [{ type: 'tool_use', id: use, name: 'Bash', input: { command } }]);
  out({ type: 'control_request', request_id, request: { subtype: 'hook_callback', callback_id: hookId, tool_use_id: use, input: { hook_event_name: 'PreToolUse', session_id: sid, transcript_path: '', cwd: process.cwd(), tool_name: 'Bash', tool_input: { command }, tool_use_id: use } } });
  const r = await new Promise((res) => asks.set(request_id, res));
  return r?.hookSpecificOutput?.permissionDecision ?? 'none';
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const it = queue.shift();
    init();
    if (it.notif) {
      // 알림과 메시지가 겹치면 메시지가 알림 차례에 합쳐진다(실측)
      await wait(30);
      const m = queue.findIndex((x) => x.text?.includes('MERGE'));
      const merged = m >= 0 ? queue.splice(m, 1)[0] : null;
      const d = toolwake ? await hook('git status') : null;
      const text = `알림 답${d ? ` · 도구 ${d}` : ''}${merged ? ' · 합침' : ''}`;
      assistant('end_turn', [{ type: 'text', text }]); result(text, 'task-notification');
      continue;
    }
    const t = it.text;
    if (t.includes('TOOLWAKE')) toolwake = true;
    if (t.includes('AMBIENT')) { tasks.set('amb', { desc: 'live updates', ambient: true }); changed(); }
    for (let i = 0; i < Number(/FOREVER(\d?)/.exec(t)?.[1] || (t.includes('FOREVER') ? 1 : 0)); i++) startTask('sh', ['-c', 'sleep 321 & wait'], `python3 -m http.server 87${n} --token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345`, finished);
    const s = /SHORT:(\d+)/.exec(t); if (s) startTask('sh', ['-c', `sleep ${Number(s[1]) / 1000}`], 'npm test', finished);
    const slow = /SLOW:(\d+)/.exec(t);
    if (slow && await wait(Number(slow[1])) === 'stop') { result('', null, 'error_during_execution'); continue; }
    const text = `답: ${t.slice(-60)}`;
    assistant('end_turn', [{ type: 'text', text }]); result(text);
  }
  busy = false;
  if (closed && ![...tasks.values()].some((x) => !x.ambient)) process.exit(0);
}

const rl = createInterface({ input: process.stdin });
rl.on('close', () => { closed = true; if (!busy && ![...tasks.values()].some((x) => !x.ambient)) process.exit(0); });
rl.on('line', (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.type === 'control_response') { asks.get(m.response.request_id)?.(m.response.response); asks.delete(m.response.request_id); return; }
  if (m.type === 'control_request') {
    if (m.request.subtype === 'initialize') hookId = m.request.hooks?.PreToolUse?.[0]?.hookCallbackIds?.[0] ?? null;
    if (m.request.subtype === 'interrupt') stopNow?.();
    if (m.request.subtype === 'stop_task') {
      const t = tasks.get(m.request.task_id);
      // 셸만 끈다(자식은 남는다) → 실행기가 남은 자식까지 정리하는지 본다
      if (t) { tasks.delete(m.request.task_id); t.child.kill('SIGKILL'); changed(); out({ type: 'system', subtype: 'task_notification', task_id: m.request.task_id, status: 'stopped', summary: '', output_file: '', ...base() }); }
    }
    out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    return;
  }
  if (m.type === 'user') { const c = m.message.content; queue.push({ text: typeof c === 'string' ? c : c.map((x) => x.text ?? '').join('') }); void pump(); }
});
