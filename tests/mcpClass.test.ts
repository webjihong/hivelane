import { describe, expect, it } from 'vitest';
import { classifyTool, toolWords } from '../server/mcp/catalog.ts';
import { classifyCai } from '../server/mcp/claudeai.ts';
import { McpRegistry, roleAccess, toolClass } from '../server/mcp/index.ts';
import { memorySecrets } from '../server/mcp/secrets.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { testEnv } from './helpers.ts';

/** Notion MCP(mcp.notion.com) 실제 도구 이름 */
const NOTION_READ = ['notion-fetch', 'notion-search', 'notion-get-users', 'notion-get-teams', 'notion-get-comments', 'notion-get-self', 'notion-query-data-sources', 'notion-query-meeting-notes', 'notion-list-pages', 'notion-get-context', 'notion-get-async-task', 'notion-calendar-list-events', 'notion-memory-search', 'notion-download-attachment', 'notion-view-version', 'notion-read-session-event', 'notion-list-page-backlinks', 'notion-get-file-content'];
const NOTION_WRITE = ['notion-create-pages', 'notion-update-page', 'notion-create-comment', 'notion-create-database', 'notion-update-data-source', 'notion-duplicate-page', 'notion-create-view', 'notion-set-comment-reaction', 'notion-calendar-create-events', 'notion-restore-version', 'notion-spawn-session'];
const NOTION_DANGER = ['notion-delete-pages', 'notion-move-pages', 'notion-delete-comment'];

describe('외부 연결 도구 분류 — 이름 낱말', () => {
  it('접두사·뒤 동사·카멜도 낱말로 쪼갠다', () => {
    expect(toolWords('notion-fetch')).toEqual(['notion', 'fetch']);
    expect(toolWords('scenarios_list')).toEqual(['scenarios', 'list']);
    expect(toolWords('getFileContents')).toEqual(['get', 'file', 'contents']);
  });

  it('Notion: fetch·search·get·query·list·view·read·download·context 는 읽기, 만들기·고치기는 쓰기, 지우기·옮기기는 위험', () => {
    for (const t of NOTION_READ) expect([t, classifyTool('notion', t)]).toEqual([t, 'read']);
    for (const t of NOTION_WRITE) expect([t, classifyTool('notion', t)]).toEqual([t, 'write']);
    for (const t of NOTION_DANGER) expect([t, classifyTool('notion', t)]).toEqual([t, 'danger']);
  });

  it('GitHub·Slack·Make 도 같은 규칙(조회 동사가 앞·뒤 어디에 있든)', () => {
    for (const t of ['get_file_contents', 'list_commits', 'search_code', 'get_me', 'pull_request_read', 'issue_read', 'get_pull_request', 'get_commit', 'get_workflow_run', 'list_tags', 'get_label']) expect([t, classifyTool('github', t)]).toEqual([t, 'read']);
    for (const t of ['create_issue', 'add_issue_comment', 'issue_write', 'update_pull_request']) expect([t, classifyTool('github', t)]).toEqual([t, 'write']);
    for (const t of ['merge_pull_request', 'push_files', 'delete_file']) expect(classifyTool('github', t)).toBe('danger');
    for (const t of ['slack_read_channel', 'slack_read_thread', 'slack_search_public', 'slack_search_users', 'slack_read_user_profile']) expect([t, classifyTool('slack', t)]).toEqual([t, 'read']);
    expect(classifyTool('slack', 'slack_send_message')).toBe('write');
    for (const t of ['scenarios_list', 'scenarios_get', 'connections_list', 'hooks_get']) expect([t, classifyTool('make', t)]).toEqual([t, 'read']);
    expect(classifyTool('make', 'scenarios_update')).toBe('write');
    expect(classifyTool('make', 'scenarios_run')).toBe('danger');
  });

  it('도구 주석: destructiveHint 는 늘 위험 · readOnlyHint 는 이름에 바꾸는 동사가 없을 때만 읽기 · 모르는 이름은 쓰기', () => {
    expect(classifyTool('custom', 'weather', { readOnly: true })).toBe('read');
    expect(classifyTool('custom', 'weather')).toBe('write');
    expect(classifyTool('custom', 'create_note', { readOnly: true })).toBe('write');
    expect(classifyTool('custom', 'list_notes', { destructive: true })).toBe('danger');
  });

  it('claude.ai 연결(접두사 붙은 Notion 도구)도 읽기로', () => {
    for (const t of ['notion-fetch', 'notion-search', 'notion-get-users', 'notion-query-data-sources']) expect([t, classifyCai(t)]).toEqual([t, 'read']);
    expect(classifyCai('notion-create-pages')).toBe('write');
    expect(classifyCai('notion-delete-pages')).toBe('danger');
    // 아티팩트 규칙은 그대로
    expect(classifyCai('edit_version', { shared_live: 'org' })).toBe('danger');
  });
});

describe('읽기 전용 역할의 실행 게이트', () => {
  it('explore·review·db·security 에 Notion 읽기를 주면 fetch·search·get·query·list 는 통과, 만들기·고치기·지우기·옮기기는 막힘', async () => {
    const { store } = testEnv();
    const reg = new McpRegistry(store, memorySecrets());
    const c = reg.create({ service: 'notion' });
    await reg.setSecret(c.id, 'secret_x');
    reg.setOrg(DEFAULT_ORG, c.id, {});
    for (const key of ['explore', 'review', 'db', 'security']) {
      const access = roleAccess({ key, connections: { notion: 'read' } }, 'notion', false);
      expect(access).toBe('read');
      const s = await reg.forSession({ orgId: DEFAULT_ORG, teamId: 't', who: 'team' }, () => access);
      for (const t of ['notion-fetch', 'notion-search', 'notion-get-users', 'notion-query-data-sources', 'notion-list-pages', 'notion-get-context']) expect([key, t, s.gate(`mcp__notion__${t}`, { id: 'p1' })]).toEqual([key, t, { allow: true }]);
      for (const t of ['notion-create-pages', 'notion-update-page', 'notion-delete-pages', 'notion-move-pages']) {
        const g = s.gate(`mcp__notion__${t}`, {});
        expect([t, 'allow' in g && g.allow]).toEqual([t, false]);
        expect((g as { reason: string }).reason).toContain('읽기만');
      }
    }
  });

  it('예전 연결 시험 때 저장한 분류(쓰기)는 쓰지 않고 지금 규칙으로 다시 계산 — 실행 게이트·연결 화면 모두', async () => {
    const { store } = testEnv();
    const reg = new McpRegistry(store, memorySecrets());
    const c = reg.create({ service: 'notion' });
    await reg.setSecret(c.id, 'secret_x');
    reg.setOrg(DEFAULT_ORG, c.id, {});
    store.db.prepare('UPDATE mcp_connections SET tools = ? WHERE id = ?').run(JSON.stringify([{ name: 'notion-fetch', cls: 'write' }, { name: 'notion-search', cls: 'write' }]), c.id);
    expect(reg.get(c.id)!.tools).toEqual([{ name: 'notion-fetch', cls: 'read' }, { name: 'notion-search', cls: 'read' }]);
    const s = await reg.forSession({ orgId: DEFAULT_ORG, teamId: 't', who: 'team' }, () => 'read');
    expect(s.gate('mcp__notion__notion-fetch', {})).toEqual({ allow: true });
    // 직접 추가: 주석이 없던 예전 저장(읽기)은 readOnly 주석으로 본다 · 새 저장은 ro/de
    expect(toolClass('custom', 'weather', undefined, { name: 'weather', cls: 'read' })).toBe('read');
    expect(toolClass('custom', 'weather', undefined, { name: 'weather', cls: 'write' })).toBe('write');
    expect(toolClass('custom', 'zap', undefined, { name: 'zap', cls: 'danger', de: true })).toBe('danger');
    expect(toolClass('github', 'weather', undefined, { name: 'weather', cls: 'write', ro: true })).toBe('read');
  });
});
