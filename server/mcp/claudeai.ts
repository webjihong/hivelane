/**
 * claude.ai 계정 연결 — AI 계정(claude.ai 로그인)에 딸린 연결(Gmail·Drive·Notion·Claude Docs …)과 claude-artifacts 를
 * 조직마다 연결별로 켜고 끈다. 기본은 모두 끔(0단계 cd04651: ENABLE_CLAUDEAI_MCP_SERVERS=false + strictMcpConfig 유지).
 *
 * 조사(2026-12-10, Agent SDK 0.3.329 · CLI 2.1.329/2.1.341):
 * - claude.ai 연결 목록: CLI 가 그 계정 OAuth 로 /v1/mcp_servers 를 읽어 {type:'claudeai-proxy', url, id} 로 붙인다.
 *   차단(env=false·strict)을 유지한 채 이 정의를 mcpServers 로 직접 넘기면 그 연결 하나만 붙는다(실측: Claude Docs 9개 도구 connected).
 *   → 목록은 프롬프트 없는 세션을 잠깐 띄워 mcpServerStatus() 로 읽는다(토큰을 Hivelane 이 만지지 않음, 토큰 안 씀).
 * - claude-artifacts: claude.ai 연결 목록에 없는 CLI 내장 항목(https://api.anthropic.com/api/artifacts/mcp, 그 계정 로그인으로 인증).
 *   SDK 세션에선 기본 꺼짐(sdk_default_off) → CLAUDE_CODE_ARTIFACT=1 이면 붙는다. strictMcpConfig 면 붙지 않는다(managed_or_strict_mcp_config).
 *   SDK 에 든 CLI 2.1.329 는 404, 맥에 설치된 CLI 2.1.341 은 연결됨(도구 42개) → 이 세션은 맥의 claude 실행 파일을 쓴다.
 *   strict 를 끄면 프로젝트 .mcp.json 등도 읽힐 수 있지만, 허용 도구(allowedTools)·dontAsk·도구 게이트가 이 세션에 없는 연결의 도구를 모두 거절한다.
 * - 내장 Artifact 도구(파일을 바로 게시)는 승인 카드를 거치지 않으므로 넣지 않는다(게시는 MCP publish_files → 승인 카드).
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { query, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeAiConnector, ClaudeAiListView, McpToolClass } from '../../shared/types.ts';
import { bus } from '../bus.ts';
import { st } from '../i18n.ts';
import { logger } from '../log.ts';
import type { Store } from '../store.ts';
import { nowIso } from '../util.ts';
import { binPath } from '../binaries.ts';
import { nameClass } from './catalog.ts';

const log = logger('claudeai');

/** CLI 내장 아티팩트 연결의 세션 서버 이름(도구 mcp__claude-artifacts__*) */
export const ARTIFACTS = 'claude-artifacts';
/** 조직 설정 키 */
const ORG_KEY = (orgId: string) => `cai:org:${orgId}`;
const LIST_KEY = (accountId: string) => `cai:list:${accountId}`;

/** 연결 이름 → 조직 설정·세션 서버 이름에 쓰는 키(계정이 달라도 같은 이름이면 같은 키) */
export function caiKey(name: string): string {
  if (name === ARTIFACTS) return ARTIFACTS;
  return name.replace(/^claude\.ai\s+/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'x';
}
/** 세션 서버 이름(도구 mcp__<이름>__*) */
export const caiServer = (key: string) => (key === ARTIFACTS ? ARTIFACTS : `cai_${key}`);

const ARTIFACTS_ITEM: ClaudeAiConnector = { key: ARTIFACTS, name: 'claude-artifacts', url: 'https://api.anthropic.com/api/artifacts/mcp', id: null, status: 'builtin', tools: null, builtin: true };

/**
 * 도구 분류. claude-artifacts: guide·list·get·read·describe·db 조회 = 읽기, edit_version·publish_*·create·copy·db 쓰기 = 쓰기,
 * delete = 위험. 그 밖 연결: 지우기·보내기·이체·결제 = 위험, 조회 동사 = 읽기, 나머지 = 쓰기(모르면 안전한 쪽).
 */
const CAI_READ = /^(guide|list|get|read|search|fetch|find|query|view|describe|retrieve|lookup|show|count|check|whoami|download|db_(get|list|query|whoami|usage|profiles|rules_get))/i;
const CAI_DANGER = /(delete|remove|destroy|drop|truncate|purge|wipe|send|transfer|refund|charge|payment|pay_|execute|exec_)/i;
export function classifyCai(tool: string, input?: unknown, hints?: { readOnly?: boolean; destructive?: boolean }): McpToolClass {
  if (CAI_DANGER.test(tool) || hints?.destructive) return 'danger';
  if (CAI_READ.test(tool)) return 'read';
  // 이미 공유된 아티팩트(사람·조직·공개)를 고치면 받은 사람에게 바로 보인다 — Claude Code 도 매번 사람 확인을 요구한다 → 매번 카드
  if (isSharedArtifactWrite(input)) return 'danger';
  // claude.ai 연결 도구는 서비스 접두사가 붙는다(notion-fetch · notion-search) — 낱말로 본다
  const n = nameClass(tool);
  if (n) return n;
  return hints?.readOnly ? 'read' : 'write';
}
/** 공유된 아티팩트 쓰기인가(shared_live: users·org·public) */
export const isSharedArtifactWrite = (input: unknown): boolean => {
  const v = (input as { shared_live?: unknown } | null)?.shared_live;
  return typeof v === 'string' && v !== 'owner' && v !== '';
};

/** 맥에 설치된 claude 실행 파일(아티팩트 연결용 · SDK 에 든 CLI 는 404) */
let localBin: string | null | undefined;
export function localClaudeBin(): string | null {
  if (localBin !== undefined) return localBin;
  const cands = [process.env.HIVELANE_CLAUDE_BIN, join(homedir(), '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'].filter((x): x is string => !!x);
  localBin = null;
  for (const c of cands) {
    if (!existsSync(c)) continue;
    try { execFileSync(c, ['--version'], { timeout: 10_000, stdio: 'pipe' }); localBin = c; break; } catch { /* 다음 후보 */ }
  }
  return localBin;
}

export interface OrgCai { enabled: boolean; po: boolean }

export class ClaudeAiDirectory {
  private running = new Map<string, Promise<ClaudeAiListView>>();
  constructor(private deps: {
    store: Store;
    /** 계정 id → 그 계정 로그인 환경(CLAUDE_CONFIG_DIR) */
    envOf: (accountId: string) => Record<string, string> | null;
    /** 시험용: 목록 읽기 대체 */
    fetchList?: (env: Record<string, string>) => Promise<{ name: string; status: string; url?: string; id?: string; tools?: number }[]>;
  }) {}

  /** 계정의 연결 목록(마지막으로 읽은 것) · claude-artifacts 는 늘 맨 앞 */
  cached(accountId: string): ClaudeAiListView {
    const v = this.deps.store.getKv<ClaudeAiListView | null>(LIST_KEY(accountId), null);
    const items = (v?.items ?? []).filter((x) => !x.builtin);
    return { account_id: accountId, at: v?.at ?? null, error: v?.error ?? null, items: [ARTIFACTS_ITEM, ...items] };
  }

  /** 계정의 claude.ai 연결을 다시 읽는다(프롬프트 없는 세션 · 15초 안팎) */
  refresh(accountId: string): Promise<ClaudeAiListView> {
    const cur = this.running.get(accountId);
    if (cur) return cur;
    const p = (async () => {
      const env = this.deps.envOf(accountId);
      let view: ClaudeAiListView;
      if (!env) view = { account_id: accountId, at: nowIso(), error: st('없는 계정입니다'), items: [] };
      else {
        try {
          const rows = await (this.deps.fetchList ?? listViaSdk)(env);
          view = { account_id: accountId, at: nowIso(), error: null, items: rows.filter((r) => r.url && r.id).map((r) => ({ key: caiKey(r.name), name: r.name.replace(/^claude\.ai\s+/i, ''), url: r.url!, id: r.id!, status: r.status === 'connected' ? 'ok' : r.status === 'needs-auth' ? 'needs-auth' : 'error', tools: r.tools ?? null })) };
        } catch (e) {
          view = { account_id: accountId, at: nowIso(), error: (e instanceof Error ? e.message : String(e)).slice(0, 200), items: this.cached(accountId).items.filter((x) => !x.builtin) };
        }
      }
      this.deps.store.setKv(LIST_KEY(accountId), view);
      bus.changed('mcp');
      return this.cached(accountId);
    })().finally(() => this.running.delete(accountId));
    this.running.set(accountId, p);
    return p;
  }

  /* ---------- 조직별 켜기 ---------- */
  org(orgId: string): Record<string, OrgCai> { return this.deps.store.getKv<Record<string, OrgCai>>(ORG_KEY(orgId), {}); }
  setOrg(orgId: string, key: string, p: { enabled?: boolean; po?: boolean }): void {
    const all = this.org(orgId);
    const cur = all[key] ?? { enabled: false, po: true };
    const next = { enabled: p.enabled ?? cur.enabled, po: p.po ?? cur.po };
    if (!next.enabled) delete all[key]; else all[key] = next;
    this.deps.store.setKv(ORG_KEY(orgId), all);
    // 누가·언제 켰는지 남긴다(설정 › 조직 › 권한 판단 기록 · 서버 기록) — 예전엔 기록이 없어 켠 시점을 알 수 없었다
    if (cur.enabled !== next.enabled || (next.enabled && cur.po !== next.po)) {
      const what = `claude.ai 연결 ${key}: ${next.enabled ? `켬(총괄 ${next.po ? '사용' : '안 씀'})` : '끔'}`;
      log.info(`${orgId} ${what}`);
      this.deps.store.db.prepare('INSERT INTO permit_log (org_id, team_id, kind, subject, decision, by, reason, scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
        .run(orgId, '-', 'setting', what, next.enabled ? 'on' : 'off', '사용자(맥 화면)', '설정 › 연결 › claude.ai 계정 연결', nowIso());
    }
    bus.changed('mcp');
  }

  /**
   * 이 세션에 붙일 claude.ai 연결: 조직이 켠 것(총괄이면 「총괄도」) ∩ 세션 계정에 실제로 있는 것.
   * artifacts=true 면 러너가 CLAUDE_CODE_ARTIFACT=1·strict 끔·맥의 claude 로 띄운다.
   */
  forSession(orgId: string, who: 'po' | 'team', accountId: string | null): { servers: Record<string, McpServerConfig>; items: ClaudeAiConnector[]; artifacts: boolean; missing: string[] } {
    const on = Object.entries(this.org(orgId)).filter(([, v]) => v.enabled && (who === 'team' || v.po)).map(([k]) => k);
    const servers: Record<string, McpServerConfig> = {};
    const items: ClaudeAiConnector[] = [];
    const missing: string[] = [];
    let artifacts = false;
    if (!on.length) return { servers, items, artifacts, missing };
    const list = accountId ? this.cached(accountId).items : [ARTIFACTS_ITEM];
    for (const k of on) {
      const it = list.find((x) => x.key === k);
      if (!it) { missing.push(k); continue; }
      if (it.builtin) {
        if (!localClaudeBin()) { missing.push(k); continue; }
        artifacts = true; items.push(it); continue;
      }
      if (it.status === 'needs-auth' || !it.id) { missing.push(k); continue; }
      // SDK 형식(McpClaudeAIProxyServerConfig)은 상태 보기용 타입이라 McpServerConfig 에 없지만 mcpServers 로 넘기면 그대로 붙는다(실측)
      servers[caiServer(k)] = { type: 'claudeai-proxy', url: it.url, id: it.id } as unknown as McpServerConfig;
      items.push(it);
    }
    return { servers, items, artifacts, missing };
  }
}

/** 프롬프트 없는 세션을 잠깐 띄워 그 계정의 claude.ai 연결 정의를 읽는다(차단 env 를 이 세션만 풀어 목록을 받음 · 도구는 안 씀) */
async function listViaSdk(env: Record<string, string>): Promise<{ name: string; status: string; url?: string; id?: string; tools?: number }[]> {
  let release!: () => void;
  const hold = new Promise<void>((r) => { release = r; });
  async function* idle(): AsyncGenerator<never> { await hold; }
  const q = query({ prompt: idle(), options: { cwd: tmpdir(), settingSources: [], strictMcpConfig: false, ...(binPath('claude') ? { pathToClaudeCodeExecutable: binPath('claude')! } : {}), env: { ...process.env, ...env, ENABLE_CLAUDEAI_MCP_SERVERS: 'true', CLAUDE_CODE_ARTIFACT: '0' } } });
  try {
    // 연결 목록은 비동기로 붙는다: claudeai 항목이 2초 동안 그대로면 끝(최대 25초)
    let last = '';
    let stable = 0;
    let rows: { name: string; status: string; url?: string; id?: string; tools?: number }[] = [];
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const s = await q.mcpServerStatus();
      rows = s.filter((x) => (x as { scope?: string }).scope === 'claudeai' || (x.config as { type?: string } | undefined)?.type === 'claudeai-proxy').map((x) => {
        const c = x.config as { url?: string; id?: string } | undefined;
        return { name: x.name, status: x.status, url: c?.url, id: c?.id, tools: (x as { tools?: unknown[] }).tools?.length };
      });
      const sig = JSON.stringify(rows.map((r) => [r.name, r.status]));
      const pending = rows.some((r) => r.status === 'pending');
      if (sig === last && !pending && i >= 4) { if (++stable >= 2) break; } else stable = 0;
      last = sig;
    }
    log.info(`claude.ai 연결 ${rows.length}개 읽음`);
    return rows;
  } finally {
    release();
    q.close();
  }
}
