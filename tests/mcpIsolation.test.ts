import { describe, expect, it } from 'vitest';
import { mcpIsolation } from '../server/agents/runner.ts';

describe('0단계 MCP 격리', () => {
  it('claude.ai 계정 연결은 늘 차단, 넘긴 서버만(strict) — 사용자 MCP 는 「내 환경」+조직 허용일 때만', () => {
    expect(mcpIsolation({})).toEqual({ options: { strictMcpConfig: true }, env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } });
    expect(mcpIsolation({ envMine: true }).options.strictMcpConfig).toBe(true);
    expect(mcpIsolation({ envMine: false, userMcp: true }).options.strictMcpConfig).toBe(true);
    const mine = mcpIsolation({ envMine: true, userMcp: true });
    expect(mine.options.strictMcpConfig).toBe(false);
    expect(mine.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
  });
});
