/**
 * 조직 나누기(이관)와 합치기(되돌리기).
 * - 앱을 켜면 마이그레이션이 모든 것을 기본 조직(o-default) 하나에 넣는다(지금과 똑같이 동작).
 * - 사용자가 이관 화면에서 「백업하고 나누기」를 누를 때만 실제로 나눈다: DB 백업 → 기본 조직 총괄 대화 요약(원본 보관) → 한 트랜잭션으로 배정.
 * - 「조직 합치기」는 모든 것을 기본 조직으로 되돌린다(이것도 먼저 백업).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OrgMigrationDraft } from '../shared/types.ts';
import type { AppConfig } from './config.ts';
import { logger } from './log.ts';
import { DEFAULT_ORG, TEAM_ORG_TABLES, type Store } from './store.ts';

const log = logger('orgs');

export interface MigratePlan {
  /** key 는 화면에서 붙인 이름표. default: true 인 조직이 기본 조직(o-default)을 이어받는다(지금 총괄 대화가 남는 곳) */
  orgs: { key: string; name: string; color: string; po_brief?: string; default?: boolean }[];
  projects: Record<string, string>;
  teams?: Record<string, string>;
  proposals?: Record<string, string>;
  /** 'common' = 모든 조직이 읽는 공통 메모 */
  knowledge?: Record<string, string>;
}

export class OrgError extends Error {}

/** 일하는 팀·총괄이 있으면 나누지 않는다 */
export function busyCount(store: Store): number {
  return store.listTeams("state IN ('running','reviving')").length;
}

/** 이관 화면에 보여 줄 초안: 저장해 둔 초안이 있으면 그것, 없으면 모두 기본 조직 */
export function migrationDraft(store: Store): OrgMigrationDraft {
  const saved = store.getKv<Partial<MigratePlan> | null>('org_draft', null);
  const orgs = saved?.orgs?.length ? saved.orgs.map((o) => ({ key: o.key, name: o.name, color: o.color, projectIds: Object.entries(saved.projects ?? {}).filter(([, k]) => k === o.key).map(([p]) => p) }))
    : [{ key: 'A', name: store.getOrg(DEFAULT_ORG)?.name ?? '기본', color: '#e8833a', projectIds: store.listProjects().map((p) => p.id) }];
  const firstKey = orgs[0]!.key;
  const projOrg = (pid: string | null) => (pid ? orgs.find((o) => o.projectIds.includes(pid))?.key ?? firstKey : null);
  const projects = store.listProjects();
  const standing = store.listTeams("lifetime = 'standing' AND state != 'archived'").map((t) => ({ id: t.id, name: t.name, project_id: t.project_id, org: projOrg(t.project_id) ?? saved?.teams?.[t.id] ?? null }));
  const loose = store.listTeams("project_id IS NULL AND state != 'archived'");
  const knowledge = store.listKnowledge();
  const guess = (name: string): string | null => {
    const n = name.toLowerCase();
    for (const p of projects) {
      const key = p.name.toLowerCase().replace(/[^a-z0-9가-힣]+/g, '-');
      if (n.includes(key) || n.includes(p.name.toLowerCase())) return projOrg(p.id);
    }
    return null;
  };
  return {
    orgs,
    projects: projects.map((p) => ({ id: p.id, name: p.name, org: projOrg(p.id)! })),
    standing,
    unassigned: {
      teams: loose.map((t) => ({ id: t.id, name: t.name, state: t.state, lifetime: t.lifetime })),
      proposals: (store.db.prepare("SELECT id, title, status FROM proposals WHERE project_id IS NULL ORDER BY created_at DESC LIMIT 100").all() as { id: string; title: string; status: string }[]),
      knowledge: knowledge.filter((k) => !saved?.knowledge?.[k.id] && !guess(k.name)).map((k) => ({ id: k.id, name: k.name, kind: k.kind, suggest: 'common' })),
    },
    knowledge: knowledge.map((k) => ({ id: k.id, name: k.name, kind: k.kind, org: saved?.knowledge?.[k.id] ?? guess(k.name) ?? 'common' })),
    busyTeams: busyCount(store),
    migrated: !!store.getKv<unknown>('orgs_migrated', null),
  };
}

/** 이관 전 백업(되돌리기용) */
export async function backupDb(store: Store, cfg: AppConfig, tag: string): Promise<string> {
  const dir = join(cfg.home, 'backups');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${tag}-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  await store.db.backup(file);
  return file;
}

/**
 * 실제 나누기(한 트랜잭션). 요약·백업은 부르는 쪽이 먼저 한다.
 * 기본 조직(o-default)은 default 표시된 조직이 이름·색을 이어받는다 → 지금 총괄 대화·세션은 그 조직에 남는다.
 */
export function applyMigration(store: Store, plan: MigratePlan): Record<string, string> {
  if (!plan.orgs.length) throw new OrgError('조직이 하나도 없습니다');
  const keys = new Set(plan.orgs.map((o) => o.key));
  if (keys.size !== plan.orgs.length) throw new OrgError('조직 이름표가 겹칩니다');
  const def = plan.orgs.find((o) => o.default) ?? plan.orgs[0]!;
  const ids: Record<string, string> = {};
  store.db.transaction(() => {
    for (const o of plan.orgs) {
      if (o.key === def.key) {
        store.updateOrg(DEFAULT_ORG, { name: o.name, color: o.color, po_brief: o.po_brief ?? '', archived: false });
        ids[o.key] = DEFAULT_ORG;
      } else {
        ids[o.key] = store.insertOrg({ name: o.name, color: o.color }).id;
        if (o.po_brief) store.updateOrg(ids[o.key]!, { po_brief: o.po_brief });
      }
    }
    const to = (k: string | undefined) => (k && ids[k]) || DEFAULT_ORG;
    for (const [pid, k] of Object.entries(plan.projects)) store.moveProjectToOrg(pid, to(k));
    for (const [tid, k] of Object.entries(plan.teams ?? {})) store.moveTeamToOrg(tid, to(k));
    for (const [id, k] of Object.entries(plan.proposals ?? {})) {
      store.db.prepare('UPDATE proposals SET org_id = ? WHERE id = ?').run(to(k), id);
      store.db.prepare('UPDATE po_chat SET org_id = ? WHERE proposal_id = ?').run(to(k), id);
    }
    for (const [id, k] of Object.entries(plan.knowledge ?? {})) {
      const org = k === 'common' ? null : to(k);
      store.db.prepare('UPDATE po_knowledge SET org_id = ? WHERE id = ?').run(org, id);
      store.db.prepare("UPDATE fts_map SET org_id = ? WHERE source_type = 'knowledge' AND source_id = ?").run(org, id);
    }
    store.setKv('orgs_migrated', { at: new Date().toISOString(), orgs: ids });
    store.setKv('org_draft', null);
  })();
  log.info(`조직 나누기: ${plan.orgs.map((o) => `${o.name}(${ids[o.key]})`).join(', ')}`);
  return ids;
}

/** 되돌리기: 모든 것을 기본 조직으로 합치고 다른 조직은 보관한다(공통 메모는 그대로 공통) */
export function mergeAll(store: Store): void {
  store.db.transaction(() => {
    for (const t of ['projects', 'teams', 'tasks', 'proposals', 'scripts', ...TEAM_ORG_TABLES]) store.db.prepare(`UPDATE ${t} SET org_id = ? WHERE org_id IS NOT NULL AND org_id != ?`).run(DEFAULT_ORG, DEFAULT_ORG);
    // 기억은 이름이 겹치면 기본 조직 것을 남기고 나머지는 이름에 조직을 붙인다
    const rows = store.db.prepare('SELECT k.id, k.name, o.name org FROM po_knowledge k JOIN orgs o ON o.id = k.org_id WHERE k.org_id != ?').all(DEFAULT_ORG) as { id: string; name: string; org: string }[];
    for (const r of rows) {
      const clash = store.db.prepare('SELECT 1 FROM po_knowledge WHERE org_id = ? AND name = ?').get(DEFAULT_ORG, r.name);
      store.db.prepare('UPDATE po_knowledge SET org_id = ?, name = ? WHERE id = ?').run(DEFAULT_ORG, clash ? `${r.name} (${r.org})` : r.name, r.id);
    }
    store.db.prepare("UPDATE fts_map SET org_id = ? WHERE source_type = 'knowledge' AND org_id IS NOT NULL").run(DEFAULT_ORG);
    store.db.prepare('UPDATE orgs SET archived = 1 WHERE id != ?').run(DEFAULT_ORG);
    store.setKv('orgs_migrated', null);
  })();
  store.updateOrg(DEFAULT_ORG, {});
  log.info('조직 합치기: 모두 기본 조직으로');
}

/** 요약 원본 보관 + 다음 세션이 읽을 요약 저장 */
export function saveHandoff(store: Store, workDir: string, orgId: string, text: string, rawChat: string): string {
  mkdirSync(workDir, { recursive: true });
  const at = new Date().toISOString();
  const file = join(workDir, `handoff-${at.replace(/[:.]/g, '-')}.md`);
  writeFileSync(file, `# 조직 나누기 전 총괄 대화 요약 (${at})\n\n${text}\n\n---\n\n## 원본: 최근 총괄 대화\n\n${rawChat}\n`);
  store.setKv(`org_handoff:${orgId}`, { text, at, file });
  return file;
}
