import { describe, expect, it } from 'vitest';
import { mcpIsolation, permissionFor } from '../server/agents/runner.ts';
import { ARTIFACTS, caiKey, classifyCai, ClaudeAiDirectory } from '../server/mcp/claudeai.ts';
import { McpRegistry } from '../server/mcp/index.ts';
import { memorySecrets } from '../server/mcp/secrets.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { testEnv } from './helpers.ts';

// 아티팩트 연결은 맥의 claude 실행 파일이 있어야 켜진다 — 시험에선 --version 이 되는 아무 실행 파일
process.env.HIVELANE_CLAUDE_BIN = '/bin/echo';

const LIST = [
  { name: 'claude.ai Notion', status: 'connected', url: 'https://mcp.notion.com/mcp', id: 'mcpsrv_notion', tools: 74 },
  { name: 'claude.ai Gmail', status: 'connected', url: 'https://gmailmcp.googleapis.com/mcp/v1', id: 'mcpsrv_gmail', tools: 10 },
  { name: 'claude.ai SlickTrip', status: 'needs-auth', url: 'https://mcp.slicktrip.com/mcp', id: 'mcpsrv_trip' },
];

async function setup() {
  const { store } = testEnv();
  const L = store.insertOrg({ name: '렌시스·알림' });
  const dir = new ClaudeAiDirectory({ store, envOf: (id) => (id === 'acc-1' ? { CLAUDE_CONFIG_DIR: '/tmp/x' } : null), fetchList: async () => LIST });
  await dir.refresh('acc-1');
  const reg = new McpRegistry(store, memorySecrets());
  reg.cai = dir;
  return { store, dir, reg, L: L.id };
}

describe('claude.ai 계정 연결(연결별 켜기)', () => {
  it('도구 분류: 아티팩트 guide·list·get·read = 읽기, edit_version·publish_* = 쓰기, delete = 위험 · 보내기 = 위험', () => {
    for (const t of ['guide', 'list_artifacts', 'get_artifact', 'read_artifact', 'db_query']) expect(classifyCai(t)).toBe('read');
    for (const t of ['edit_version', 'publish_version', 'publish_files', 'create_from_type', 'db_write']) expect(classifyCai(t)).toBe('write');
    expect(classifyCai('delete_artifact')).toBe('danger');
    expect(classifyCai('send_email')).toBe('danger');
    expect(caiKey('claude.ai Google Sheets')).toBe('google_sheets');
    expect(caiKey(ARTIFACTS)).toBe(ARTIFACTS);
  });

  it('계정 목록: 읽은 연결 + claude-artifacts(내장) · 로그인 필요 표시', async () => {
    const { dir } = await setup();
    const v = dir.cached('acc-1');
    expect(v.items.map((x) => x.key)).toEqual([ARTIFACTS, 'notion', 'gmail', 'slicktrip']);
    expect(v.items.find((x) => x.key === 'slicktrip')?.status).toBe('needs-auth');
    expect((await dir.refresh('없는계정')).error).toBeTruthy();
  });

  it('기본은 모두 끔 · L 에서 claude-artifacts 만 켜면 L 세션에만 · 다른 연결·다른 조직은 안 붙음 · 끄면 다시 안 붙음', async () => {
    const { dir, L } = await setup();
    expect(dir.forSession(L, 'team', 'acc-1')).toMatchObject({ artifacts: false, items: [] });
    dir.setOrg(L, ARTIFACTS, { enabled: true });
    const s = dir.forSession(L, 'team', 'acc-1');
    expect(s.artifacts).toBe(true);
    expect(Object.keys(s.servers)).toEqual([]); // 아티팩트는 CLI 내장(서버 정의 없이 env 로)
    expect(dir.forSession(DEFAULT_ORG, 'team', 'acc-1').artifacts).toBe(false);
    // 총괄도 기본 켬 · 끄면 총괄 세션엔 없음
    expect(dir.forSession(L, 'po', 'acc-1').artifacts).toBe(true);
    dir.setOrg(L, ARTIFACTS, { po: false });
    expect(dir.forSession(L, 'po', 'acc-1').artifacts).toBe(false);
    // 다른 claude.ai 연결은 하나씩 claudeai-proxy 로 · 로그인 필요인 연결은 빠지고 이유
    dir.setOrg(L, 'notion', { enabled: true });
    dir.setOrg(L, 'slicktrip', { enabled: true });
    const s2 = dir.forSession(L, 'team', 'acc-1');
    expect(s2.servers).toEqual({ cai_notion: { type: 'claudeai-proxy', url: 'https://mcp.notion.com/mcp', id: 'mcpsrv_notion' } });
    expect(s2.missing).toEqual(['slicktrip']);
    // 계정에 없는 연결
    expect(dir.forSession(L, 'team', 'acc-없음').missing).toContain('notion');
    dir.setOrg(L, ARTIFACTS, { enabled: false });
    expect(dir.forSession(L, 'team', 'acc-1').artifacts).toBe(false);
  });

  it('세션 게이트: 읽기는 바로, 쓰기는 승인 카드(허락 선택지) · 이 세션에 없는 연결은 거절', async () => {
    const { reg, dir, L } = await setup();
    dir.setOrg(L, ARTIFACTS, { enabled: true });
    const w = { orgId: L, teamId: 't1', who: 'team' as const };
    const s = await reg.forSession(w, () => 'write', 'acc-1');
    expect(s.artifacts).toBe(true);
    expect(s.allowed).toContain('mcp__claude-artifacts');
    expect(s.note).toContain('claude-artifacts');
    expect(s.gate('mcp__claude-artifacts__read_artifact', { slug: 'x' })).toEqual({ allow: true });
    const g = s.gate('mcp__claude-artifacts__publish_version', { slug: 'test' });
    expect('ask' in g && g.ask).toMatchObject({ service: 'claudeai', connId: `cai:${ARTIFACTS}`, tool: 'publish_version', cls: 'write' });
    expect(s.gate('mcp__cai_gmail__search', {})).toMatchObject({ allow: false });
    // 역할 권한이 「읽기만」이면 쓰기 거절
    const ro = await reg.forSession(w, () => 'read', 'acc-1');
    expect(ro.gate('mcp__claude-artifacts__edit_version', {})).toMatchObject({ allow: false });
    // 다른 조직 세션엔 없음
    const other = await reg.forSession({ orgId: DEFAULT_ORG, teamId: 't2', who: 'team' }, () => 'write', 'acc-1');
    expect(other.artifacts).toBeFalsy();
    expect(other.gate('mcp__claude-artifacts__read_artifact', {})).toMatchObject({ allow: false });
  });

  it('공유된 아티팩트(사람·조직·공개) 쓰기는 위험 → 「연결 전체 항상 허락」이 있어도 매번 카드 · 내 것만이면 기록대로', async () => {
    expect(classifyCai('publish_files', { slug: 'a', shared_live: 'public' })).toBe('danger');
    expect(classifyCai('edit_version', { shared_live: 'org' })).toBe('danger');
    expect(classifyCai('edit_version', { shared_live: 'owner' })).toBe('write');
    expect(classifyCai('get_artifact', { shared_live: 'public' })).toBe('read');
    const { reg, dir, L } = await setup();
    dir.setOrg(L, ARTIFACTS, { enabled: true });
    reg.grant(L, `cai:${ARTIFACTS}:*`, 'conn', 't');
    const s = await reg.forSession({ orgId: L, teamId: null, who: 'po' }, () => 'write', 'acc-1');
    expect(s.gate('mcp__claude-artifacts__edit_version', { slug: 'a' })).toEqual({ allow: true });
    const g = s.gate('mcp__claude-artifacts__publish_files', { slug: 'a', shared_live: 'public' });
    expect('ask' in g && g.ask).toMatchObject({ tool: 'publish_files', cls: 'danger' });
  });

  it('총괄 세션: 켜진 claude-artifacts 가 허용 목록에(mcp__claude-artifacts) · 끄면 빠짐 — 턴마다 다시 계산되므로 세션 도중·이어 쓰기·재시작 뒤에도 같음', async () => {
    const { reg, dir, L } = await setup();
    const w = { orgId: L, teamId: null, who: 'po' as const };
    expect((await reg.forSession(w, () => 'write', 'acc-1')).allowed).not.toContain('mcp__claude-artifacts');
    dir.setOrg(L, ARTIFACTS, { enabled: true });
    const s = await reg.forSession(w, () => 'write', 'acc-1');
    expect(s.allowed).toContain('mcp__claude-artifacts');
    expect(s.artifacts).toBe(true);
  });

  it('권한: 아티팩트 세션은 default + canUseTool — 게이트를 통과한 호출만 허락, 나머지는 거절 · 다른 세션은 dontAsk', async () => {
    expect(permissionFor({}, new Set())).toEqual({ permissionMode: 'dontAsk' });
    const gated = new Set(['tu-ok']);
    const p = permissionFor({ claudeArtifacts: true }, gated);
    expect(p.permissionMode).toBe('default');
    const call = (id: string) => p.canUseTool!('mcp__claude-artifacts__publish_files', { slug: 'a' }, { signal: new AbortController().signal, toolUseID: id } as never);
    expect(await call('tu-ok')).toEqual({ behavior: 'allow', updatedInput: { slug: 'a' } });
    expect(await call('tu-other')).toMatchObject({ behavior: 'deny' });
  });

  it('열어 둔 입력(openPrompt): 첫 메시지 하나를 주고 close 할 때까지 끝나지 않는다(백그라운드 작업 알림 차례에도 훅이 답하게)', async () => {
    const { openPrompt } = await import('../server/agents/runner.ts');
    const p = openPrompt('안녕');
    const it = p.iter[Symbol.asyncIterator]();
    const first = await it.next();
    expect(first.value).toMatchObject({ type: 'user', message: { role: 'user', content: '안녕' } });
    let ended = false;
    const next = it.next().then((r) => { ended = !!r.done; });
    await new Promise((r) => setTimeout(r, 20));
    expect(ended).toBe(false);
    p.close();
    await next;
    expect(ended).toBe(true);
    // 먼저 닫아도 바로 끝난다
    const q = openPrompt('x'); q.close();
    const it2 = q.iter[Symbol.asyncIterator]();
    await it2.next();
    expect((await it2.next()).done).toBe(true);
  });

  it('설정 기록: claude.ai 연결을 켜고 끄면 권한 판단 기록에 남는다(누가·언제)', async () => {
    const { store, dir, L } = await setup();
    dir.setOrg(L, ARTIFACTS, { enabled: true });
    dir.setOrg(L, ARTIFACTS, { enabled: true }); // 바뀐 게 없으면 안 남김
    dir.setOrg(L, ARTIFACTS, { po: false });
    dir.setOrg(L, ARTIFACTS, { enabled: false });
    const rows = store.db.prepare("SELECT kind, subject, decision, by FROM permit_log WHERE org_id = ? ORDER BY id").all(L) as { kind: string; subject: string; decision: string; by: string }[];
    expect(rows.map((r) => r.decision)).toEqual(['on', 'on', 'off']);
    expect(rows[0]).toMatchObject({ kind: 'setting', by: '사용자(맥 화면)' });
    expect(rows[1]!.subject).toContain('총괄 안 씀');
  });

  it('러너 격리: 아티팩트를 켠 세션만 strict 끔 + CLAUDE_CODE_ARTIFACT=1, claude.ai 자동 목록은 늘 차단', () => {
    expect(mcpIsolation({ claudeArtifacts: true })).toEqual({ options: { strictMcpConfig: false }, env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_ARTIFACT: '1' } });
    expect(mcpIsolation({})).toEqual({ options: { strictMcpConfig: true }, env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
  });
});
