/** 「할 일」 화면이 예전 「지금 볼 것」에 있던 것을 하나도 빠뜨리지 않는지 — 실제 서버 스냅샷으로 그려 본다 */
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { StateSnapshot } from '../shared/types.ts';
import { createApp } from '../server/http/app.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { PoHub } from '../server/po/hub.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { testEnv } from './helpers.ts';

const mem = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.localStorage ??= { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
g.window ??= { addEventListener: () => {}, removeEventListener: () => {}, scrollTo: () => {}, matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
g.location ??= { hash: '', search: '', pathname: '/', href: 'http://localhost/' };
g.history ??= { replaceState: () => {} };
mem.set('hl-lang', 'ko');

it('질문 · 명령 승인 · 실패 · 장애 · 제안 · 새 답변 · 일하는 팀 · 열린 PR 이 모두 보인다', async () => {
  const { cfg, store } = testEnv();
  const runner: TurnRunner = { async runTurn() { throw new Error('안 씀'); } };
  const notifier = new NullNotifier();
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier });
  const hub = new PoHub({ cfg, store, runner, orch, search: new Search(store), notifier });
  const roles = store.getTemplate('tpl-dev')!.roles;
  const prop = (title: string) => store.insertProposal({ org_id: DEFAULT_ORG, project_id: null, title, instruction: title, brief: title, template_id: 'tpl-dev', roles, priority: 'normal', budget_usd: 5, note: '' } as never);
  const team = (title: string, p: object) => { const t = orch.createFromProposal(prop(title).id); store.updateTeam(t.id, p); return t; };
  const q = (o: object) => JSON.stringify({ options: [], asked_at: new Date().toISOString(), ...o });
  team('질문 팀', { state: 'waiting_human', question: q({ text: '색을 고르세요', options: ['파랑', '빨강'] }) });
  team('승인 팀', { state: 'waiting_human', question: q({ text: '이 명령을 실행할까요', options: ['승인', '거절'], kind: 'approval', command: 'x' }) });
  // 사용자가 직접 시킨 일의 실패(총괄이 맡긴 일의 실패는 총괄이 알리므로 카드가 없다 — 예전과 같음)
  store.addMessage({ team_id: team('망한 팀', { state: 'failed' }).id, from_label: '사용자', to_label: 'PM', kind: 'instruction', body: '직접 시킴' });
  team('바쁜 팀', { state: 'running', started_at: new Date().toISOString() });
  const s = orch.createStanding({ name: '늘 있는 팀', project_id: null, template_id: 'tpl-ops', brief: '상시' });
  store.updateTeam(s.id, { state: 'down', error: '끊김' });
  const news = orch.createStanding({ name: '답한 팀', project_id: null, template_id: 'tpl-ops', brief: '상시' });
  store.addMessage({ team_id: news.id, from_label: 'PM', to_label: '사용자', kind: 'report', body: '다 됐습니다 보고' });
  store.addChat({ role: 'po', body: '총괄이 한 말' });
  prop('새 팀 제안');
  const proj = store.insertProject({ name: 'shop', path: cfg.home, base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: [], memory_paths: [], default_template_id: null });
  const pr = { project_id: proj.id, project_name: 'shop', number: 7, title: '열린 풀리퀘', url: 'https://github.com/acme/shop/pull/7', state: 'OPEN', draft: false, head: 'a', base: 'main', author: 'x', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), merged_at: null, review: null, checks: 'none', check_list: [], mergeable: 'UNKNOWN', merge_state: 'UNKNOWN', team_id: null };
  const app = createApp({ cfg, store, orch, engine: { last: null, teamUsage: {} }, po: hub, search: {}, notifier, prs: { prs: [pr], problems: {} } } as never);
  const res = await app.request('/api/state', { headers: { host: `127.0.0.1:${cfg.port}` } }, { incoming: { socket: { localPort: cfg.port }, headers: {} } });
  expect(res.status).toBe(200);
  const { Now } = await import('../web/src/Now.tsx');
  const { chat, scopeSnap } = await import('../web/src/store.ts');
  chat.set(await (await app.request('/api/chat', { headers: { host: `127.0.0.1:${cfg.port}` } }, { incoming: { socket: { localPort: cfg.port }, headers: {} } })).json() as never); // 화면은 총괄 대화를 /api/chat 로 따로 받는다
  const html = renderToString(createElement(Now, { snap: scopeSnap(await res.json() as StateSnapshot, DEFAULT_ORG)!, focus: [] })).replace(/<!-- -->/g, '');
  expect(html).toContain('class="tq"');
  for (const x of ['색을 고르세요', '파랑', '이 명령을 실행할까요', '망한 팀', '늘 있는 팀', '새 팀 제안', '바쁜 팀', '답한 팀', '다 됐습니다 보고', '총괄이 한 말', '열린 PR 1', '모두 읽음으로']) expect(html, x).toContain(x);
});
