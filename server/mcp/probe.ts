/**
 * 연결 시험: 실제로 MCP 서버에 붙어 도구 목록을 받고 읽기/쓰기/위험으로 분류한다.
 * 토큰은 헤더로만 쓰고 결과·오류 글에서 가린다.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { McpToolClass } from '../../shared/types.ts';
import { classifyTool } from './catalog.ts';
import { redact } from './index.ts';

export interface ProbeResult { ok: boolean; status: 'ok' | 'needs-login' | 'expired' | 'error'; note: string | null; tools: { name: string; cls: McpToolClass; ro?: boolean; de?: boolean }[]; server: string | null; account?: string | null }

export async function probe(service: string, cfg: McpServerConfig, timeoutMs = 20_000): Promise<ProbeResult> {
  const client = new Client({ name: 'hivelane', version: '1' });
  const transport = cfg.type === 'http'
    ? new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers ?? {} } })
    : cfg.type === 'stdio' || !('type' in cfg) ? new StdioClientTransport({ command: (cfg as { command: string }).command, args: (cfg as { args?: string[] }).args ?? [], env: { ...process.env, ...((cfg as { env?: Record<string, string> }).env ?? {}) } as Record<string, string> }) : null;
  if (!transport) return { ok: false, status: 'error', note: 'unsupported transport', tools: [], server: null };
  const timer = setTimeout(() => void client.close().catch(() => {}), timeoutMs);
  try {
    await client.connect(transport);
    const list = await client.listTools();
    // 주석(ro·de)도 저장 — 실행 때 분류를 지금 규칙으로 다시 계산하며 함께 쓴다
    const tools = list.tools.map((t) => { const ro = !!t.annotations?.readOnlyHint; const de = !!t.annotations?.destructiveHint; return { name: t.name, cls: classifyTool(service, t.name, { readOnly: ro, destructive: de }), ...(ro ? { ro } : {}), ...(de ? { de } : {}) }; });
    const sv = client.getServerVersion();
    // 계정 이름(읽기 도구가 있으면): GitHub get_me
    let account: string | null = null;
    if (service === 'github' && tools.some((t) => t.name === 'get_me')) {
      try {
        const r = await client.callTool({ name: 'get_me', arguments: {} });
        const text = (r.content as { type: string; text?: string }[] | undefined)?.find((c) => c.type === 'text')?.text ?? '';
        const j = JSON.parse(text) as { login?: string; name?: string };
        account = j.login ? `@${j.login}${j.name ? ` (${j.name})` : ''}` : null;
      } catch { /* 계정 이름은 없어도 된다 */ }
    }
    return { ok: true, status: 'ok', note: null, tools, server: sv ? `${sv.name} ${sv.version}` : null, account };
  } catch (e) {
    const msg = redact(e instanceof Error ? e.message : String(e));
    const auth = /\b401\b|unauthori[sz]ed|invalid[_ ]token|authentication/i.test(msg);
    return { ok: false, status: auth ? 'needs-login' : 'error', note: msg.slice(0, 300), tools: [], server: null };
  } finally {
    clearTimeout(timer);
    await client.close().catch(() => {});
  }
}
