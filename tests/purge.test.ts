import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NullNotifier } from '../server/notify/index.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { DELETED, deleteSessionFiles, expandFrom, flushRotations, purgeMessages } from '../server/purge.ts';
import { Search } from '../server/search/index.ts';
import { DEFAULT_BLOCKED, DEFAULT_HEAVY, DEFAULT_ORG } from '../server/store.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { makeRepo, testEnv } from './helpers.ts';

const SECRET = '비밀 계획: 렌시스 3분기 가격을 17% 올린다(내부 전용)';

function setup() {
  const { cfg, store } = testEnv();
  const repo = makeRepo();
  const project = store.insertProject({ name: 'demo', path: repo, base_ref: 'main', deps_strategy: 'none', heavy_patterns: DEFAULT_HEAVY, blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: 'tpl-ops' });
  const runner: TurnRunner = { runTurn: async () => ({ ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 1 }) };
  const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(1), notifier: new NullNotifier() });
  const team = orch.createStanding({ org_id: DEFAULT_ORG, name: 'ops', project_id: project.id, template_id: 'tpl-ops', brief: 'x' });
  // 세션 파일(가짜 Claude 설정 폴더)
  const claude = mkdtempSync(join(tmpdir(), 'claude-'));
  const sess = (id: string) => { const d = join(claude, 'projects', '-Users-x-proj'); mkdirSync(d, { recursive: true }); const p = join(d, `${id}.jsonl`); writeFileSync(p, JSON.stringify({ message: { content: SECRET } }) + '\n'); return p; };
  return { cfg, store, team, claude, sess };
}

describe('채팅 메시지 완전 삭제', () => {
  it('대화·FTS·벡터 지도·search_records·요약·사건·인용·첨부·세션 jsonl 어디에도 원문이 남지 않고, 감사엔 건수만', async () => {
    const e = setup();
    // 첨부 이미지
    mkdirSync(e.cfg.uploadsDir, { recursive: true });
    const up = 'u-abcdefabcdef.png';
    writeFileSync(join(e.cfg.uploadsDir, up), 'png');
    // 총괄 대화: 사용자 메시지(원문 + 첨부) · 총괄 답
    const u = e.store.addChat({ role: 'user', body: `${SECRET}\n\n![x](/api/uploads/${up})`, org_id: DEFAULT_ORG });
    const keep = e.store.addChat({ role: 'po', body: '다른 이야기(남아야 함)', org_id: DEFAULT_ORG });
    // 인용한 메시지
    const quoting = e.store.addChat({ role: 'user', body: `> 인용(#c${u.id} · 12-04 10:00 · 사용자)\n> ${SECRET}\n\n이거 언제 해?`, org_id: DEFAULT_ORG });
    // 파생: 요약·사건·결정에 원문이 들어감
    e.store.addSummary({ team_id: e.team.id, stage: '기획', body: `총괄 지시 요약 — ${SECRET}` });
    e.store.addPoEvent('team_reply', e.team.id, { asked: SECRET, answer: 'ok' });
    e.store.addDecision(e.team.id, 'agent', 'note', `지시: ${SECRET}`);
    // 총괄·PM 세션
    const po = e.store.poAgent(DEFAULT_ORG) ?? e.store.insertAgent({ org_id: DEFAULT_ORG, team_id: null, role_key: 'po', role_name: 'PO', model: 'opus', run_mode: 'session', system_prompt: '', allowed_tools: [] });
    e.store.updateAgent(po.id, { session_id: 'sess-po-12345678' });
    const poFile = e.sess('sess-po-12345678');
    const search = new Search(e.store);
    expect((await search.search('렌시스 3분기 가격')).length).toBeGreaterThan(0);

    const r = purgeMessages(e.store, e.cfg, [{ src: 'po', id: u.id }], { by: '사용자', dirs: [e.claude] });
    expect(r.deleted).toBe(1);
    expect(r.files).toBe(1);
    // 대화·색인
    const dump = (sql: string) => JSON.stringify(e.store.db.prepare(sql).all());
    expect(dump('SELECT * FROM po_chat')).not.toContain('3분기 가격');
    expect(dump('SELECT * FROM search_fts')).not.toContain('3분기 가격');
    expect(dump('SELECT * FROM fts_map WHERE source_type = \'chat\'')).not.toContain(`"source_id":"${u.id}"`);
    expect(await search.search('렌시스 3분기 가격')).toHaveLength(0); // search_records 와 같은 검색
    // 파생 기록
    for (const sql of ['SELECT * FROM work_summaries', 'SELECT * FROM po_events', 'SELECT * FROM po_decisions', 'SELECT * FROM messages']) expect(dump(sql)).not.toContain('3분기 가격');
    expect(dump('SELECT * FROM work_summaries')).toContain(DELETED);
    // 인용은 깨지지 않고 「(삭제된 메시지)」
    const q = e.store.db.prepare('SELECT body FROM po_chat WHERE id = ?').get(quoting.id) as { body: string };
    expect(q.body).toContain(`> 인용(#c${u.id}`);
    expect(q.body).toContain(`> ${DELETED}`);
    expect(q.body).toContain('이거 언제 해?');
    // 남아야 하는 것
    expect(e.store.db.prepare('SELECT id FROM po_chat WHERE id = ?').get(keep.id)).toBeTruthy();
    // 첨부 파일
    expect(existsSync(join(e.cfg.uploadsDir, up))).toBe(false);
    // AI 세션 기억: 세션 비움 + jsonl 삭제
    expect(existsSync(poFile)).toBe(false);
    expect(e.store.getAgent(po.id)!.session_id).toBeNull();
    // 감사: 건수만
    const audit = e.store.getKv<unknown[]>('purge:log', []);
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain('3분기');
    expect(audit[0]).toMatchObject({ by: '사용자', count: 1 });
  });

  it('팀 채널: 「이 메시지부터 아래 전부」 · 일하는 중이면 세션 비우기는 턴이 끝난 뒤', () => {
    const e = setup();
    const aId = e.store.addMessage({ team_id: e.team.id, from_label: '사용자', to_label: 'PM', kind: 'instruction', body: `첫 지시 ${SECRET}` });
    e.store.addMessage({ team_id: e.team.id, from_label: 'PM', to_label: '사용자', kind: 'report', body: '첫 답(남음)' });
    void aId;
    const bId = e.store.addMessage({ team_id: e.team.id, from_label: '사용자', to_label: 'PM', kind: 'instruction', body: '둘째 지시: 비밀 B' });
    e.store.addMessage({ team_id: e.team.id, from_label: 'PM', to_label: '사용자', kind: 'report', body: '둘째 답: 비밀 B 처리' });
    const items = expandFrom(e.store, { src: 'team', id: bId });
    expect(items).toHaveLength(2);
    const pm = e.store.agentByRole(e.team.id, 'pm')!;
    e.store.updateAgent(pm.id, { session_id: 'sess-pm-abcdefgh' });
    const f = e.sess('sess-pm-abcdefgh');
    let busy = true;
    const r = purgeMessages(e.store, e.cfg, items, { by: '사용자', dirs: [e.claude], busy: () => busy });
    expect(r.deleted).toBe(2);
    expect(r.sessions.some((s) => !s.applied)).toBe(true);
    expect(existsSync(f)).toBe(true); // 아직 일하는 중
    busy = false;
    expect(flushRotations(e.store, [e.claude], () => busy)).toBe(1);
    expect(existsSync(f)).toBe(false);
    expect(e.store.getAgent(pm.id)!.session_id).toBeNull();
    const left = e.store.teamDetail(e.team.id)!.messages.map((m) => m.body);
    expect(left.some((x) => x.includes('첫 답'))).toBe(true);
    expect(left.join('\n')).not.toContain('비밀 B');
  });

  it('세션 파일 이름이 이상하면 아무것도 지우지 않는다', () => {
    expect(deleteSessionFiles(['/tmp'], '../../etc')).toBe(0);
  });
});
