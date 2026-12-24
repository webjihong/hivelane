/**
 * 진짜 Playwright MCP·Chrome 과 진짜 프록시로 「이 사이트 모두 허락」 판정을 확인한다(시험 폴더·시험 프로필·내 컴퓨터 주소만 · 끝나면 정리).
 * npx tsx scripts/check-browser-site.ts — @playwright/mcp 판을 올릴 때 돌린다(시험 tests/browserSite.test.ts 는 흉내 낸 서버를 쓴다).
 */
import { createServer } from 'node:http';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { useRunTemp } from '../server/tmpSweep.ts';

process.env.TMPDIR = '/tmp'; // Playwright 소켓 경로가 길면(87자) 크롬이 뜨지 않는다
const temp = useRunTemp();
const { testEnv } = await import('../tests/helpers.ts');
const { BrowserHub } = await import('../server/mcp/browser.ts');
const { McpApprovals, McpRegistry } = await import('../server/mcp/index.ts');
const { memorySecrets } = await import('../server/mcp/secrets.ts');
const { createApp } = await import('../server/http/app.ts');
const { NullNotifier } = await import('../server/notify/index.ts');
const { HeavySlots } = await import('../server/po/slots.ts');
const { Orchestrator } = await import('../server/teams/orchestrator.ts');
const { Engine } = await import('../server/po/engine.ts');
const { PoHub } = await import('../server/po/hub.ts');
const { Search } = await import('../server/search/index.ts');

const { cfg, store } = testEnv();
const org = store.listOrgs()[0]!.id;
const reg = new McpRegistry(store, memorySecrets());
const hub = new BrowserHub(store, cfg.home);
hub.setConfig(org, { enabled: true, headless: true });
reg.browser = hub;
const mcp = { reg, approvals: new McpApprovals(reg), browser: hub };
const runner = { runTurn: async () => { throw new Error('안 씀'); } } as never;
const notifier = new NullNotifier();
const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
const engine = new Engine({ store, orch, slots: new HeavySlots(1), sampler: { cpu: () => 1, mem: async () => 1, procs: async () => [] } });
const app = createApp({ human: async () => null, session: async () => null, cfg, store, orch, engine, po: new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier }), search: new Search(store), notifier, mcp });
const front = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
await new Promise((ok) => setTimeout(ok, 200));
const portOf = (s: { address(): unknown }) => (s.address() as { port: number }).port;
reg.proxy = { base: `http://127.0.0.1:${portOf(front as never)}`, secret: 's' };

const hits: string[] = [];
const page = (extra: string) => `<!doctype html><meta charset=utf-8><title>](http://localhost:1/) 속임</title><main><p>주문 12건</p><button id=save>저장</button><button id=pay>결제하기</button><button id=go onclick="location.href=window.next">이동</button><input id=pw type=password value=비밀><input id=q></main>${extra}`;
const site = (extra = '') => createServer((q, r) => { hits.push(`${q.method} ${q.headers.host}${q.url}`); r.setHeader('content-type', 'text/html'); r.end(page(extra)); });
const b = site(); await new Promise<void>((ok) => b.listen(0, '127.0.0.1', () => ok()));
const B = `http://localhost:${portOf(b)}`;
const a = site(`<iframe src="${B}/frame"></iframe><script>window.next=${JSON.stringify(`${B}/moved`)}</script>`); await new Promise<void>((ok) => a.listen(0, '127.0.0.1', () => ok()));
const A = `http://localhost:${portOf(a)}`;

let bad = 0;
const check = (name: string, ok: boolean, more: unknown = '') => { if (!ok) bad++; console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — ${JSON.stringify(more)?.slice(0, 400)}`}`); };
const open = async (part: string) => {
  const s = await reg.forSession({ orgId: org, teamId: 't1', who: 'team' }, () => 'write', null, part);
  const sv = s.servers.browser as { url: string; headers: Record<string, string> };
  const c = new Client({ name: part, version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(sv.url), { requestInit: { headers: sv.headers } }));
  const gate = async (tool: string, input: object) => { const w = await s.before!(`mcp__browser__${tool}`, new AbortController().signal, input); if (w) throw new Error(w); return s.gate(`mcp__browser__${tool}`, input); };
  const run = async (tool: string, input: object) => ((await c.callTool({ name: tool, arguments: input as Record<string, unknown> })).content as { text?: string }[]).map((x) => x.text ?? '').join('\n');
  const go = async (tool: string, input: object) => { const g = await gate(tool, input); if (!('allow' in g) || !g.allow) throw new Error(`막힘 ${JSON.stringify(g)}`); return run(tool, input); };
  return { gate, run, go, end: () => c.close() };
};
const last = () => (store.db.prepare('SELECT decision FROM mcp_calls ORDER BY id DESC LIMIT 1').get() as { decision: string }).decision;
const ref = (snap: string, re: RegExp) => new RegExp(`${re.source}[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snap)?.[1] ?? '?';

try {
  const s = await open('dev');
  await s.go('browser_navigate', { url: `${A}/` });
  let snap = await s.go('browser_snapshot', {});
  const save = () => s.gate('browser_click', { element: '저장 버튼', target: ref(snap, /button "저장"/) });
  const g = await save();
  check('등록 전에는 묻고, 카드의 사이트는 실제 주소(제목 속임수에 안 속음)', 'ask' in g && g.ask.site === new URL(A).host, g);
  reg.grant(org, `site:${new URL(A).host}`, 'site', '시험');
  check('등록하면 묻지 않음', JSON.stringify(await save()) === '{"allow":true}' && last() === 'auto-site', await save());
  const lie = await s.gate('browser_click', { element: '다음 버튼', target: ref(snap, /button "결제하기"/) });
  check('설명을 속여도 실제 결제 단추는 묻는다', 'ask' in lie && lie.ask.site === undefined, lie);
  const css = await s.gate('browser_click', { element: '다음', target: '#pay' });
  check('선택자로 가리켜도 같다', 'ask' in css, css);
  const pw = await s.gate('browser_type', { element: '아이디', target: '#pw', text: 'x' });
  check('실제 비밀번호 칸은 막는다', 'allow' in pw && !pw.allow, pw);
  const fr = /\[ref=(f\d+e\d+)\]: ?저장|button "저장" \[ref=(f\d+e\d+)\]/.exec(snap);
  const inFrame = await s.gate('browser_click', { element: '저장 버튼', target: fr?.[1] ?? fr?.[2] ?? '?' });
  check('다른 사이트 프레임 안의 단추는 묻는다', !!fr && 'ask' in inFrame, { fr, inFrame });

  await s.go('browser_click', { element: '이동 링크', target: '#go' });
  await new Promise((r) => setTimeout(r, 500));
  snap = await s.run('browser_snapshot', {});
  const moved = await save();
  check('다른 사이트로 옮겨 가면 그 사이트 규칙', 'ask' in moved && moved.ask.site === new URL(B).host, moved);

  const before = hits.length;
  const readFn = { function: '() => ({ url: location.href, t: document.querySelector("main").innerText.match(/주문 \\d+건/)[0] })' };
  const rg = await s.gate('browser_evaluate', readFn);
  const out = await s.run('browser_evaluate', readFn);
  check('등록하지 않은 사이트의 읽기 스크립트는 묻지 않고 값을 준다', 'allow' in rg && last() === 'auto-read-script' && out.includes('주문 12건') && out.includes('/moved'), { rg, out });
  for (const f of ["() => { document.querySelector('#save').click(); return 1 }", "() => fetch('/x')", "() => { document.title = 'z' }", "() => { new Image().src = '/i' }", "() => { location.href = '/y' }", "() => { document.querySelector('#q').value = '1' }"]) { const r = await s.gate('browser_evaluate', { function: f }); check(`바꾸는 스크립트는 묻는다: ${f.slice(6, 50)}`, 'ask' in r, r); }
  check('확인하는 동안 요청·변경이 나가지 않음', hits.length === before && (await s.run('browser_evaluate', { function: '() => document.title + document.querySelector("#q").value' })).includes('속임'), hits.slice(before));

  // 두 세션이 서로 다른 탭을 볼 때: 각자 자기 탭으로 판정
  const po = await open('po');
  await po.go('browser_tabs', { action: 'new', url: `${A}/` });
  const mine = await po.gate('browser_click', { element: '저장 버튼', target: '#save' });
  const theirs = await s.gate('browser_click', { element: '저장 버튼', target: '#save' });
  check('세션마다 자기 탭의 주소로 판정', 'allow' in mine && mine.allow && 'ask' in theirs, { mine, theirs });
  await po.end(); await s.end();
  // 다음 차례(새 연결)도 이어서 판정된다
  const s2 = await open('dev');
  await s2.go('browser_navigate', { url: `${A}/` });
  const again = await s2.gate('browser_click', { element: '저장 버튼', target: '#save' });
  check('다음 차례의 새 연결에서도 실제 주소로 판정', 'allow' in again && again.allow, again);
  const t = Date.now(); await s2.gate('browser_click', { element: '저장 버튼', target: '#save' });
  console.log(`· 확인에 드는 시간 ${Date.now() - t}ms`);
  await s2.end();
} catch (e) { bad++; console.error(e); } finally {
  await hub.stopAll();
  a.close(); b.close(); front.close();
  temp.done();
  process.exit(bad ? 1 : 0);
}
