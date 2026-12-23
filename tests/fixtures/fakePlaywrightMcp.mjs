/** @playwright/mcp 0.0.86 --shared-browser-context 의 창 수명만 흉내 낸다: 도구를 부른 연결이 0이 되면 「크롬」을 닫는다. 심박이 끊긴 연결도 끊는다. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const headless = process.argv.includes('--headless');
let chrome = null;
let clients = new Set();
let tabs = [];
const open = () => {
  if (chrome) return;
  tabs = ['about:blank'];
  const c = chrome = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)', '--', `--user-data-dir=${arg('--user-data-dir')}`, headless ? '--fake-hidden' : '--fake-shown'], { stdio: 'ignore', detached: true });
  c.on('exit', () => { if (chrome === c) { chrome = null; clients = new Set(); } });
};
const drop = (s) => { if (clients.delete(s) && !clients.size) chrome?.kill(); };
const sessions = new Map();
createServer(async (req, res) => {
  const id = req.headers['mcp-session-id'];
  if (id) { const t = sessions.get(id); if (!t) { res.statusCode = 404; return res.end(); } return t.handleRequest(req, res); }
  if (req.method !== 'POST') { res.statusCode = 400; return res.end(); }
  const server = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
  const t = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: (sid) => { sessions.set(sid, t); } });
  let beating = false;
  const beat = () => Promise.race([server.ping(), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 300))]).then(() => setTimeout(beat, 100), () => server.close());
  server.onclose = () => { sessions.delete(t.sessionId); drop(server); };
  server.setRequestHandler(CallToolRequestSchema, async (r) => {
    open(); clients.add(server);
    if (!beating) { beating = true; setTimeout(beat, 100); }
    const a = r.params.arguments ?? {};
    if (a.url) { if (a.action === 'new') tabs.push(a.url); else tabs[0] = a.url; }
    return { content: [{ type: 'text', text: JSON.stringify({ tabs, chrome: chrome.pid, headless }) }] };
  });
  await server.connect(t);
  await t.handleRequest(req, res);
}).listen(Number(arg('--port')), '127.0.0.1');
process.on('SIGTERM', () => { if (process.env.FAKE_LEAK) process.exit(0); chrome?.kill(); setTimeout(() => process.exit(0), 50); });
