/**
 * 외부 MCP 서비스 카탈로그 — 화면 분류·연결 방식·인증·도구 분류(읽기/쓰기/위험).
 * 근거: .omc/plans/mcp-connections.md §1 (공식 문서 출처). 1단계는 GitHub·Notion·Slack·Make(+ 브라우저 · 직접 추가).
 */
import type { McpCategory, McpToolClass } from '../../shared/types.ts';

export interface CatalogEntry {
  service: string;
  name: string;
  category: McpCategory;
  transport: 'http' | 'stdio';
  url?: string;
  /** token: 토큰을 Bearer 로 · oauth: 로그인(DCR) · oauth-app: 사용자가 앱 등록(client id/secret) 뒤 로그인 · none */
  auth: 'token' | 'oauth' | 'oauth-app' | 'none';
  /** 토큰도 받는 OAuth 서비스(로그인 대신 토큰을 넣어도 됨) */
  tokenOk?: boolean;
  tokenHint?: string;
  docs: string;
  /** 매번 승인(자동은 사용자가 그 항목만 고를 때) */
  danger?: RegExp;
  /** 이름만으로 읽기인데 쓰기인 도구 등 덮어쓰기 */
  write?: RegExp;
  read?: RegExp;
  /** 1 = 지금 연결 가능 · 2·3 = 화면에 「준비 중」 */
  phase: 1 | 2 | 3;
}

export const CATALOG: CatalogEntry[] = [
  {
    service: 'github', name: 'GitHub', category: 'dev', transport: 'http', url: 'https://api.githubcopilot.com/mcp/', auth: 'token',
    tokenHint: 'Personal access token (fine-grained 권장 · 필요한 저장소·권한만)', docs: 'https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp-in-your-ide/set-up-the-github-mcp-server',
    danger: /merge|push|delete|create_or_update_file|create_repository|fork|update_ref|create_branch/i, phase: 1,
  },
  {
    service: 'notion', name: 'Notion', category: 'comm', transport: 'http', url: 'https://mcp.notion.com/mcp', auth: 'oauth', docs: 'https://developers.notion.com/guides/mcp/get-started-with-mcp',
    danger: /delete|archive|move/i, phase: 1,
  },
  {
    service: 'slack', name: 'Slack', category: 'comm', transport: 'http', url: 'https://mcp.slack.com/mcp', auth: 'oauth-app', docs: 'https://docs.slack.dev/ai/slack-mcp-server/',
    danger: /delete|remove|archive|kick/i, phase: 1,
  },
  {
    service: 'make', name: 'Make', category: 'workflow', transport: 'http', url: 'https://mcp.make.com', auth: 'oauth', tokenOk: true, tokenHint: 'Make MCP 토큰(Profile › API/MCP)', docs: 'https://developers.make.com/mcp-server/connect-using-oauth',
    // 시나리오 실행은 무엇이든 할 수 있으니 위험
    danger: /(_run$|run_|execute|replay|delete|trigger)/i, phase: 1,
  },
  { service: 'gdrive', name: 'Google Drive', category: 'comm', transport: 'http', url: 'https://drivemcp.googleapis.com/mcp/v1', auth: 'oauth-app', docs: 'https://developers.google.com/workspace/guides/configure-mcp-servers', phase: 2 },
  { service: 'gmail', name: 'Gmail', category: 'comm', transport: 'http', url: 'https://gmailmcp.googleapis.com/mcp/v1', auth: 'oauth-app', docs: 'https://developers.google.com/workspace/gmail/api/reference/mcp', danger: /send|delete/i, phase: 2 },
  { service: 'linear', name: 'Linear', category: 'issues', transport: 'http', url: 'https://mcp.linear.app/mcp', auth: 'oauth', tokenOk: true, docs: 'https://linear.app/docs/mcp', phase: 2 },
  { service: 'atlassian', name: 'Jira · Confluence', category: 'issues', transport: 'http', url: 'https://mcp.atlassian.com/v1/mcp', auth: 'oauth', docs: 'https://support.atlassian.com/atlassian-rovo-mcp-server/docs/configuring-authentication-via-api-token', phase: 2 },
  { service: 'sentry', name: 'Sentry', category: 'ops', transport: 'http', url: 'https://mcp.sentry.dev/mcp', auth: 'oauth', docs: 'https://docs.sentry.io/product/sentry-mcp', phase: 2 },
  { service: 'context7', name: 'Context7', category: 'devtools', transport: 'http', url: 'https://mcp.context7.com/mcp', auth: 'none', docs: 'https://github.com/upstash/context7', phase: 2 },
  { service: 'zapier', name: 'Zapier', category: 'workflow', transport: 'http', url: 'https://mcp.zapier.com/api/v1/connect', auth: 'oauth', tokenOk: true, docs: 'https://docs.zapier.com/mcp/get-started/authentication', danger: /run|execute|send/i, phase: 2 },
  { service: 'vercel', name: 'Vercel', category: 'dev', transport: 'http', url: 'https://mcp.vercel.com', auth: 'oauth', docs: 'https://vercel.com/docs/agent-resources/vercel-mcp', danger: /deploy/i, phase: 2 },
  { service: 'supabase', name: 'Supabase', category: 'db', transport: 'http', url: 'https://mcp.supabase.com/mcp', auth: 'oauth', docs: 'https://supabase.com/docs/guides/mcp', danger: /execute_sql|apply_migration|delete/i, phase: 2 },
  { service: 'postgres', name: 'PostgreSQL', category: 'db', transport: 'stdio', auth: 'token', docs: 'https://code.claude.com/docs/en/agent-sdk/mcp', danger: /execute|sql/i, phase: 2 },
  { service: 'stripe', name: 'Stripe', category: 'pay', transport: 'http', url: 'https://mcp.stripe.com', auth: 'oauth', docs: 'https://docs.stripe.com/mcp', danger: /create|refund|cancel|update|delete/i, phase: 3 },
  { service: 'hubspot', name: 'HubSpot', category: 'pay', transport: 'http', url: 'https://mcp.hubspot.com', auth: 'oauth-app', docs: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server', phase: 3 },
  { service: 'datadog', name: 'Datadog', category: 'ops', transport: 'http', url: 'https://mcp.datadoghq.com/v1/mcp', auth: 'oauth', docs: 'https://docs.datadoghq.com/mcp_server/setup.md', phase: 3 },
  { service: 'figma', name: 'Figma', category: 'design', transport: 'http', url: 'https://mcp.figma.com/mcp', auth: 'oauth', docs: 'https://developers.figma.com/docs/figma-mcp-server/remote-server-installation', phase: 3 },
  { service: 'browser', name: '브라우저', category: 'browser', transport: 'stdio', auth: 'none', docs: 'https://github.com/microsoft/playwright-mcp', danger: /evaluate|run_code|upload/i, phase: 1 },
  { service: 'custom', name: '직접 추가', category: 'custom', transport: 'http', auth: 'token', docs: '', phase: 1 },
];

export const catalogOf = (service: string): CatalogEntry | null => CATALOG.find((c) => c.service === service) ?? null;

/** 서비스를 몰라도 위험한 것 */
const DANGER = /(delete|remove|destroy|drop|truncate|merge|deploy|publish|refund|charge|payment|pay_|transfer|execute|exec_|run_sql|evaluate|purge|wipe)/i;

/**
 * 도구 이름을 낱말로 쪼갠다. 서비스 접두사(notion-fetch)·뒤에 붙는 동사(scenarios_list)·카멜(getFileContents) 모두.
 * 예전 규칙은 「이름이 조회 동사로 시작」만 봐서 notion-fetch·notion-search·slack_read_channel·scenarios_list 가 쓰기로 잘못 갔다.
 */
export function toolWords(tool: string): string[] {
  return tool.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
/** 조회 동사(낱말) */
const READ_W = new Set(['get', 'list', 'search', 'read', 'fetch', 'find', 'query', 'view', 'describe', 'retrieve', 'lookup', 'show', 'count', 'check', 'whoami', 'me', 'browse', 'download', 'context', 'preview', 'inspect', 'status', 'info', 'guide', 'export', 'diff', 'compare', 'summarize', 'summary', 'history', 'log', 'logs', 'stats', 'usage', 'profiles', 'whois', 'validate', 'explain']);
/** 바꾸는 동사(낱말) — 하나라도 있으면 조회 동사·readOnlyHint 보다 앞선다 */
const WRITE_W = new Set(['create', 'update', 'edit', 'write', 'add', 'set', 'put', 'insert', 'upsert', 'move', 'rename', 'duplicate', 'copy', 'upload', 'send', 'publish', 'reply', 'invite', 'assign', 'unassign', 'close', 'reopen', 'archive', 'unarchive', 'restore', 'delete', 'remove', 'mark', 'toggle', 'enable', 'disable', 'start', 'stop', 'cancel', 'approve', 'reject', 'submit', 'sync', 'trigger', 'execute', 'import', 'replace', 'append', 'convert', 'unlink', 'pin', 'unpin', 'watch', 'unwatch', 'react', 'share', 'unshare', 'merge', 'push', 'fork', 'deploy', 'install', 'uninstall', 'spawn', 'complete', 'resolve', 'save', 'register', 'join', 'leave', 'kick', 'ban', 'lock', 'unlock', 'grant', 'revoke', 'reset', 'clear', 'apply', 'generate', 'transfer', 'invoke']);

/** 이름만 보고(서비스 규칙 뒤) 읽기/쓰기 — 바꾸는 동사가 있으면 쓰기, 조회 동사만 있으면 읽기, 둘 다 없으면 null */
export function nameClass(tool: string): 'read' | 'write' | null {
  const w = toolWords(tool);
  if (w.some((x) => WRITE_W.has(x))) return 'write';
  if (w.some((x) => READ_W.has(x))) return 'read';
  return null;
}

/**
 * 도구 하나의 분류. 이름은 MCP 도구 이름(접두사 없이). 모르는 건 쓰기로(안전한 쪽).
 * 순서: 위험(서비스 규칙·공통 위험 낱말·destructiveHint) → 서비스 덮어쓰기 → 이름 낱말(바꾸는 동사가 먼저) → readOnlyHint → 쓰기.
 * readOnlyHint 는 서버가 붙인 주석이라 이름에 바꾸는 동사가 있으면 믿지 않는다(위험 쪽 주석만 그대로 따른다).
 */
export function classifyTool(service: string, tool: string, hints?: { readOnly?: boolean; destructive?: boolean }): McpToolClass {
  const c = catalogOf(service);
  if (c?.danger?.test(tool) || DANGER.test(tool) || hints?.destructive) return 'danger';
  if (c?.write?.test(tool)) return 'write';
  if (c?.read?.test(tool)) return 'read';
  const n = nameClass(tool);
  if (n) return n;
  return hints?.readOnly ? 'read' : 'write';
}
