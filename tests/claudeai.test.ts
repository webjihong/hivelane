import { describe, expect, it } from 'vitest';
import { mcpIsolation } from '../server/agents/runner.ts';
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

  it('러너 격리: 아티팩트를 켠 세션만 strict 끔 + CLAUDE_CODE_ARTIFACT=1, claude.ai 자동 목록은 늘 차단', () => {
    expect(mcpIsolation({ claudeArtifacts: true })).toEqual({ options: { strictMcpConfig: false }, env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_ARTIFACT: '1' } });
    expect(mcpIsolation({})).toEqual({ options: { strictMcpConfig: true }, env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
  });
});
