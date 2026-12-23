/**
 * 진짜 Playwright MCP·Chrome 으로 전용 브라우저 창 수명을 확인한다(시험 폴더·시험 프로필만 씀 · 끝나면 정리).
 * npx tsx scripts/check-browser.ts        — 창 숨김으로 전부
 * npx tsx scripts/check-browser.ts shown  — 「맥에서 열어 로그인」이 보이는 창으로 열리는지도(창이 잠깐 뜬다)
 * @playwright/mcp 판을 올릴 때 돌린다: 시험(tests/browserHold.test.ts)은 흉내 낸 서버를 쓴다.
 */
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { useRunTemp } from '../server/tmpSweep.ts';

process.env.TMPDIR = '/tmp'; // Playwright 소켓 경로가 길면(87자) 크롬이 뜨지 않는다
const temp = useRunTemp();
const { BrowserHub } = await import('../server/mcp/browser.ts');
const { testEnv } = await import('../tests/helpers.ts');
const { cfg, store } = testEnv();
const org = store.listOrgs()[0]!.id;
const hub = new BrowserHub(store, cfg.home);
hub.setConfig(org, { enabled: true, headless: true });
// /login 은 세션 쿠키(만료 없음), /keep 은 남는 쿠키
const srv = createServer((q, r) => {
  r.setHeader('content-type', 'text/html');
  if (q.url === '/login') r.setHeader('set-cookie', 'sid=abc; Path=/');
  if (q.url === '/keep') r.setHeader('set-cookie', 'keep=1; Path=/; Max-Age=86400');
  r.end(`<title>${q.url}</title><p>cookie:[${q.headers.cookie ?? ''}]</p>`);
});
await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()));
const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const procs = () => execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(cfg.home) && !l.includes(' --type='));
const chrome = () => procs().filter((l) => l.includes('--user-data-dir='));
let bad = 0;
const check = (name: string, ok: boolean, more = '') => { if (!ok) bad++; console.log(`${ok ? '✓' : '✗'} ${name}${more ? ` — ${more}` : ''}`); };
const session = async (holder: string, hold = true) => {
  const url = await hub.ensure(org);
  const c = new Client({ name: holder, version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  const tool = async (name: string, args: Record<string, unknown>) => { if (hold) await hub.use(org, holder); const r = await c.callTool({ name, arguments: args }); return (r.content as { text?: string }[]).map((x) => x.text ?? '').join('\n'); };
  return { tool, end: () => c.close() };
};
const text = async (s: Awaited<ReturnType<typeof session>>, path: string) => { await s.tool('browser_navigate', { url: base + path }); return s.tool('browser_snapshot', {}); };

try {
  const x = await session('old', false);
  await x.tool('browser_navigate', { url: `${base}/keep` }); check('창이 열림', chrome().length === 1); await x.end(); await sleep(70_000);
  check('유지 연결이 없으면 창이 닫힌다(원래 증상)', chrome().length === 0);

  const a = await session('t1');
  await a.tool('browser_navigate', { url: `${base}/login` });
  const pid = chrome()[0];
  await a.end(); await sleep(75_000);
  check('턴이 끝나고 75초 뒤에도 같은 창', chrome().length === 1 && chrome()[0] === pid);
  const b = await session('t1');
  const list = await b.tool('browser_tabs', { action: 'list' });
  check('다음 턴에 로그인 탭이 그대로', list.includes('/login'), list.replace(/\n/g, ' ').slice(0, 160));
  const seen = await text(b, '/a');
  check('세션 쿠키·남는 쿠키 모두 이어짐', seen.includes('sid=abc') && seen.includes('keep=1'));
  const c = await session('po');
  await c.tool('browser_tabs', { action: 'new', url: `${base}/po` });
  await b.end();
  check('번갈아 쓰기: 총괄도 같은 로그인', (await text(c, '/b')).includes('sid=abc'));
  await c.end();
  check('승인 카드 스크린샷', !!(await hub.screenshot(org)));

  process.kill(Number(chrome()[0]!.trim().split(' ')[0])); await sleep(3000);
  await hub.tick(); await sleep(3000);
  check('사용자가 창을 닫으면 그대로 둠', chrome().length === 0);
  const d = await session('t1');
  check('다음에 쓰면 다시 열리고 남는 쿠키는 있음', (await text(d, '/c')).includes('keep=1'));
  await d.end();
  await hub.tick(Date.now() + 61 * 60_000);
  check('방치하면 창만 닫힘', chrome().length === 0 && hub.status(org).running);

  if (process.argv.includes('shown')) {
    await hub.open(org, `${base}/login`); await sleep(15_000);
    check('숨기기여도 「맥에서 열어 로그인」은 보이는 창, 15초 뒤에도 유지', chrome().length === 1 && !/--headless/.test(chrome()[0]!));
  } else { const e = await session('t1'); await e.tool('browser_navigate', { url: base }); await e.end(); }

  // Hivelane 이 강제 종료된 상황: 새 허브가 지난 프로세스를 치우고 새로 연다
  const before = procs().length;
  const next = new BrowserHub(store, cfg.home);
  await next.begin();
  check('비정상 종료 뒤 남은 프로세스 정리', before > 0 && procs().length === 0, `${before} → ${procs().length}`);
  await next.stopAll();
} catch (e) { bad++; console.error(e); } finally {
  await hub.stopAll(); srv.close();
  check('끝난 뒤 남은 프로세스 0', procs().length === 0);
  temp.done();
  process.exit(bad ? 1 : 0);
}
