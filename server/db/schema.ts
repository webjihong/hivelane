/** 순서대로 한 번씩만 실행되는 마이그레이션. 이미 적용된 항목은 고치지 말고 새 항목을 추가한다. */
export const MIGRATIONS: { id: number; name: string; sql: string }[] = [
  {
    id: 1,
    name: 'init',
    sql: `
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  base_ref TEXT NOT NULL,
  deps_strategy TEXT NOT NULL DEFAULT 'symlink',
  heavy_patterns TEXT NOT NULL DEFAULT '[]',
  blocked_patterns TEXT NOT NULL DEFAULT '[]',
  memory_paths TEXT NOT NULL DEFAULT '[]',
  default_template_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE team_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  roles TEXT NOT NULL,
  builtin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'open',
  template_id TEXT,
  budget_usd REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  brief TEXT NOT NULL,
  template_id TEXT,
  roles TEXT NOT NULL,
  priority TEXT NOT NULL DEFAULT 'normal',
  budget_usd REAL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  task_id TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  project_id TEXT REFERENCES projects(id),
  name TEXT NOT NULL,
  managed_by TEXT NOT NULL DEFAULT 'po',
  lifetime TEXT NOT NULL DEFAULT 'task',
  standing_brief TEXT NOT NULL DEFAULT '',
  check_command TEXT,
  check_interval_sec INTEGER,
  last_check_at TEXT,
  last_check_ok INTEGER,
  readable_team_ids TEXT NOT NULL DEFAULT '[]',
  worktree_path TEXT,
  branch TEXT,
  base_sha TEXT,
  state TEXT NOT NULL DEFAULT 'queued',
  stage INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT,
  pause_kind TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  priority TEXT NOT NULL DEFAULT 'normal',
  question TEXT,
  nudges INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  budget_usd REAL,
  error TEXT,
  last_activity_at TEXT,
  last_heartbeat_at TEXT,
  revived_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX teams_state ON teams(state);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  team_id TEXT REFERENCES teams(id),
  role_key TEXT NOT NULL,
  role_name TEXT NOT NULL,
  model TEXT NOT NULL,
  run_mode TEXT NOT NULL,
  parent_agent_id TEXT,
  session_id TEXT,
  state TEXT NOT NULL DEFAULT 'idle',
  current_step TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  allowed_tools TEXT NOT NULL DEFAULT '[]',
  cost_usd REAL NOT NULL DEFAULT 0,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  context_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX agents_team ON agents(team_id);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT, task_id TEXT, team_id TEXT,
  from_label TEXT NOT NULL,
  to_label TEXT,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX messages_team ON messages(team_id, id);

CREATE TABLE agent_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  team_id TEXT,
  kind TEXT NOT NULL,
  name TEXT,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX agent_events_agent ON agent_events(agent_id, id);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  team_id TEXT,
  tool_use_id TEXT,
  tool TEXT NOT NULL,
  command TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  waited_ms INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX runs_team ON runs(team_id, id);
CREATE INDEX runs_tool_use ON runs(tool_use_id);

CREATE TABLE checklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  text TEXT NOT NULL,
  done INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX checklist_team ON checklist(team_id, idx);

CREATE TABLE file_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT, task_id TEXT, team_id TEXT NOT NULL,
  path TEXT NOT NULL,
  change_type TEXT NOT NULL,
  lines_added INTEGER NOT NULL DEFAULT 0,
  lines_removed INTEGER NOT NULL DEFAULT 0,
  commit_sha TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX file_changes_team ON file_changes(team_id);
CREATE INDEX file_changes_path ON file_changes(project_id, path);

CREATE TABLE work_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT, task_id TEXT, team_id TEXT, agent_id TEXT,
  stage TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX work_summaries_team ON work_summaries(team_id, id);

CREATE VIRTUAL TABLE search_fts USING fts5(
  text,
  source_type UNINDEXED, source_id UNINDEXED, project_id UNINDEXED, task_id UNINDEXED, team_id UNINDEXED, created_at UNINDEXED,
  tokenize='trigram'
);

CREATE TABLE resource_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  taken_at TEXT NOT NULL,
  cpu_pct REAL NOT NULL,
  mem_pct REAL NOT NULL,
  load_avg REAL NOT NULL,
  zone TEXT NOT NULL,
  per_team TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE po_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  team_id TEXT, task_id TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  handled_at TEXT
);
CREATE INDEX po_events_pending ON po_events(handled_at, id);

CREATE TABLE po_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX po_decisions_team ON po_decisions(team_id, id);

CREATE TABLE po_chat (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  proposal_id TEXT,
  links TEXT,
  tone TEXT,
  team_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  keys TEXT NOT NULL,
  device TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
`,
  },
  {
    id: 2,
    name: 'fts_map',
    sql: `
CREATE TABLE fts_map (rowid INTEGER PRIMARY KEY, source_type TEXT NOT NULL, source_id TEXT NOT NULL, team_id TEXT);
CREATE INDEX fts_map_src ON fts_map(source_type, source_id);
CREATE INDEX fts_map_team ON fts_map(source_type, team_id);
INSERT INTO fts_map (rowid, source_type, source_id, team_id) SELECT rowid, source_type, source_id, team_id FROM search_fts;
CREATE INDEX agent_events_time ON agent_events(created_at);
CREATE INDEX runs_time ON runs(started_at);
CREATE INDEX po_events_time ON po_events(created_at);
`,
  },
  {
    id: 3,
    name: 'po_knowledge',
    sql: `
CREATE TABLE po_knowledge (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('skill','note')),
  name TEXT NOT NULL UNIQUE,
  when_to_use TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`,
  },
  {
    id: 4,
    name: 'project_git_mode',
    sql: `
ALTER TABLE projects ADD COLUMN git_mode TEXT NOT NULL DEFAULT 'none';
ALTER TABLE projects ADD COLUMN protected_branches TEXT NOT NULL DEFAULT '["prod","main","master"]';
`,
  },
  {
    id: 5,
    name: 'team_env_mode',
    sql: `ALTER TABLE teams ADD COLUMN env_mode TEXT NOT NULL DEFAULT 'isolated';`,
  },
  {
    id: 6,
    name: 'scripts',
    sql: `
CREATE TABLE scripts (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  name TEXT NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL DEFAULT '',
  confirm INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE script_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  script_id TEXT NOT NULL,
  command TEXT NOT NULL,
  cwd TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  exit_code INTEGER,
  by TEXT NOT NULL DEFAULT 'local',
  output TEXT NOT NULL DEFAULT ''
);
CREATE INDEX script_runs_script ON script_runs(script_id, id);
`,
  },
  {
    id: 7,
    name: 'cleanup_log',
    sql: `
CREATE TABLE cleanup_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  project_id TEXT,
  team_id TEXT,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  branch TEXT,
  by TEXT NOT NULL,
  discarded INTEGER NOT NULL DEFAULT 0,
  patch_path TEXT,
  patch_files INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE INDEX cleanup_log_team ON cleanup_log(team_id);
CREATE INDEX cleanup_log_at ON cleanup_log(at);
`,
  },
  {
    id: 8,
    name: 'image_gen_log',
    sql: `
CREATE TABLE image_gen_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  team_id TEXT NOT NULL,
  project_id TEXT,
  by TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL,
  out_dir TEXT NOT NULL,
  files TEXT NOT NULL DEFAULT '[]',
  n_requested INTEGER NOT NULL DEFAULT 1,
  n_made INTEGER NOT NULL DEFAULT 0,
  ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX image_gen_log_team ON image_gen_log(team_id, id);
CREATE INDEX image_gen_log_at ON image_gen_log(at);
`,
  },
  {
    id: 9,
    name: 'orgs',
    sql: `
CREATE TABLE orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#e8833a',
  icon TEXT,
  weight INTEGER NOT NULL DEFAULT 100,
  urgent_first INTEGER NOT NULL DEFAULT 1,
  guarantee INTEGER NOT NULL DEFAULT 1,
  po_brief TEXT NOT NULL DEFAULT '',
  po_model TEXT,
  po_account TEXT,
  auto_approve INTEGER,
  default_budget_usd REAL,
  sort INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
INSERT INTO orgs (id, name, color, created_at) VALUES ('o-default', '기본', '#e8833a', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
ALTER TABLE projects ADD COLUMN org_id TEXT;
UPDATE projects SET org_id = 'o-default';
ALTER TABLE teams ADD COLUMN org_id TEXT;
UPDATE teams SET org_id = 'o-default';
ALTER TABLE tasks ADD COLUMN org_id TEXT;
UPDATE tasks SET org_id = 'o-default';
ALTER TABLE proposals ADD COLUMN org_id TEXT;
UPDATE proposals SET org_id = 'o-default';
ALTER TABLE agents ADD COLUMN org_id TEXT;
UPDATE agents SET org_id = 'o-default';
ALTER TABLE po_chat ADD COLUMN org_id TEXT;
UPDATE po_chat SET org_id = 'o-default';
ALTER TABLE po_events ADD COLUMN org_id TEXT;
UPDATE po_events SET org_id = 'o-default';
ALTER TABLE po_decisions ADD COLUMN org_id TEXT;
UPDATE po_decisions SET org_id = 'o-default';
ALTER TABLE messages ADD COLUMN org_id TEXT;
UPDATE messages SET org_id = 'o-default';
ALTER TABLE work_summaries ADD COLUMN org_id TEXT;
UPDATE work_summaries SET org_id = 'o-default';
ALTER TABLE file_changes ADD COLUMN org_id TEXT;
UPDATE file_changes SET org_id = 'o-default';
ALTER TABLE fts_map ADD COLUMN org_id TEXT;
UPDATE fts_map SET org_id = 'o-default';
ALTER TABLE scripts ADD COLUMN org_id TEXT;
UPDATE scripts SET org_id = 'o-default';
ALTER TABLE cleanup_log ADD COLUMN org_id TEXT;
UPDATE cleanup_log SET org_id = 'o-default';
ALTER TABLE image_gen_log ADD COLUMN org_id TEXT;
UPDATE image_gen_log SET org_id = 'o-default';
CREATE TABLE po_knowledge_new (
  id TEXT PRIMARY KEY,
  org_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('skill','note')),
  name TEXT NOT NULL,
  when_to_use TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (org_id, name)
);
INSERT INTO po_knowledge_new (id, org_id, kind, name, when_to_use, body, source, uses, last_used_at, created_at, updated_at)
  SELECT id, 'o-default', kind, name, when_to_use, body, source, uses, last_used_at, created_at, updated_at FROM po_knowledge;
DROP TABLE po_knowledge;
ALTER TABLE po_knowledge_new RENAME TO po_knowledge;
UPDATE fts_map SET org_id = (SELECT k.org_id FROM po_knowledge k WHERE k.id = fts_map.source_id) WHERE source_type = 'knowledge';
CREATE INDEX projects_org ON projects(org_id);
CREATE INDEX teams_org ON teams(org_id, state);
CREATE INDEX po_chat_org ON po_chat(org_id, id);
CREATE INDEX po_events_org ON po_events(org_id, handled_at);
CREATE INDEX fts_map_org ON fts_map(org_id);
CREATE INDEX work_summaries_org ON work_summaries(org_id, created_at);
CREATE INDEX file_changes_org ON file_changes(org_id, created_at);
CREATE INDEX po_knowledge_org ON po_knowledge(org_id);
CREATE INDEX agents_org ON agents(org_id, role_key);
CREATE INDEX proposals_org ON proposals(org_id);
CREATE TRIGGER projects_org AFTER INSERT ON projects WHEN NEW.org_id IS NULL BEGIN UPDATE projects SET org_id = COALESCE(NULL, 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER tasks_org AFTER INSERT ON tasks WHEN NEW.org_id IS NULL BEGIN UPDATE tasks SET org_id = COALESCE((SELECT org_id FROM projects WHERE id = NEW.project_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER proposals_org AFTER INSERT ON proposals WHEN NEW.org_id IS NULL BEGIN UPDATE proposals SET org_id = COALESCE((SELECT org_id FROM projects WHERE id = NEW.project_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER teams_org AFTER INSERT ON teams WHEN NEW.org_id IS NULL BEGIN UPDATE teams SET org_id = COALESCE((SELECT org_id FROM projects WHERE id = NEW.project_id), (SELECT org_id FROM tasks WHERE id = NEW.task_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER agents_org AFTER INSERT ON agents WHEN NEW.org_id IS NULL BEGIN UPDATE agents SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER po_chat_org AFTER INSERT ON po_chat WHEN NEW.org_id IS NULL BEGIN UPDATE po_chat SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), (SELECT org_id FROM proposals WHERE id = NEW.proposal_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER po_events_org AFTER INSERT ON po_events WHEN NEW.org_id IS NULL BEGIN UPDATE po_events SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER po_decisions_org AFTER INSERT ON po_decisions WHEN NEW.org_id IS NULL BEGIN UPDATE po_decisions SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER work_summaries_org AFTER INSERT ON work_summaries WHEN NEW.org_id IS NULL BEGIN UPDATE work_summaries SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER messages_org AFTER INSERT ON messages WHEN NEW.org_id IS NULL BEGIN UPDATE messages SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), (SELECT org_id FROM projects WHERE id = NEW.project_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER file_changes_org AFTER INSERT ON file_changes WHEN NEW.org_id IS NULL BEGIN UPDATE file_changes SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), (SELECT org_id FROM projects WHERE id = NEW.project_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER image_gen_log_org AFTER INSERT ON image_gen_log WHEN NEW.org_id IS NULL BEGIN UPDATE image_gen_log SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), (SELECT org_id FROM projects WHERE id = NEW.project_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER cleanup_log_org AFTER INSERT ON cleanup_log WHEN NEW.org_id IS NULL BEGIN UPDATE cleanup_log SET org_id = COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), (SELECT org_id FROM projects WHERE id = NEW.project_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER scripts_org AFTER INSERT ON scripts WHEN NEW.org_id IS NULL BEGIN UPDATE scripts SET org_id = COALESCE((SELECT org_id FROM projects WHERE id = NEW.project_id), 'o-default') WHERE rowid = NEW.rowid; END;
CREATE TRIGGER fts_map_org AFTER INSERT ON fts_map WHEN NEW.org_id IS NULL BEGIN
  UPDATE fts_map SET org_id = CASE
    WHEN NEW.source_type = 'knowledge' THEN (SELECT org_id FROM po_knowledge WHERE id = NEW.source_id)
    ELSE COALESCE((SELECT org_id FROM teams WHERE id = NEW.team_id), CASE WHEN NEW.source_type = 'chat' THEN (SELECT org_id FROM po_chat WHERE id = CAST(NEW.source_id AS INTEGER)) END, 'o-default') END
  WHERE rowid = NEW.rowid;
END;
`,
  },
  {
    id: 10,
    name: 'progress',
    sql: `
ALTER TABLE checklist ADD COLUMN est_min REAL;
ALTER TABLE checklist ADD COLUMN act_start REAL;
CREATE TABLE team_progress (
  team_id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  planned_at TEXT,
  done_at TEXT,
  status TEXT,
  active_ms REAL NOT NULL DEFAULT 0,
  run_since INTEGER,
  shown REAL NOT NULL DEFAULT 0,
  reported REAL,
  note TEXT,
  reported_at TEXT,
  cost_start REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE work_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  org_id TEXT,
  project_id TEXT,
  title TEXT NOT NULL,
  est_min REAL,
  ai_min REAL NOT NULL,
  wait_min REAL NOT NULL,
  cost_usd REAL NOT NULL,
  steps INTEGER NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);
CREATE INDEX work_runs_org ON work_runs(org_id, id);
`,
  },
  {
    id: 11,
    name: 'org_user_mcp',
    sql: `ALTER TABLE orgs ADD COLUMN user_mcp INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    id: 12,
    name: 'mcp_connections',
    sql: `
CREATE TABLE mcp_connections (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  label TEXT NOT NULL,
  transport TEXT NOT NULL,
  url TEXT,
  command TEXT,
  args TEXT NOT NULL DEFAULT '[]',
  auth TEXT NOT NULL,
  oauth_meta TEXT NOT NULL DEFAULT '{}',
  account_name TEXT,
  secret_set INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',
  status_note TEXT,
  tool_count INTEGER,
  tools TEXT NOT NULL DEFAULT '[]',
  checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE org_connections (
  org_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  po_enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, connection_id)
);
CREATE TABLE mcp_grants (
  org_id TEXT NOT NULL,
  grant_key TEXT NOT NULL,
  level TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  PRIMARY KEY (org_id, grant_key)
);
CREATE TABLE mcp_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT,
  team_id TEXT,
  who TEXT NOT NULL,
  connection_id TEXT,
  tool TEXT NOT NULL,
  cls TEXT NOT NULL,
  decision TEXT NOT NULL,
  args_preview TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX mcp_calls_org ON mcp_calls(org_id, id);
`,
  },
  {
    id: 13,
    name: 'po_permits',
    sql: `
ALTER TABLE orgs ADD COLUMN po_permits INTEGER NOT NULL DEFAULT 0;
CREATE TABLE permit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT,
  team_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  decision TEXT NOT NULL,
  by TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  scope TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX permit_log_org ON permit_log(org_id, id);
`,
  },
  {
    id: 14,
    name: 'po_chat_activity',
    sql: `ALTER TABLE po_chat ADD COLUMN activity TEXT;`,
  },
  {
    id: 15,
    name: 'run_panel',
    sql: `
ALTER TABLE script_runs ADD COLUMN name TEXT;
ALTER TABLE script_runs ADD COLUMN kind TEXT;
ALTER TABLE script_runs ADD COLUMN waited_ms INTEGER;
ALTER TABLE scripts ADD COLUMN run_in TEXT NOT NULL DEFAULT 'panel';
CREATE INDEX script_runs_recent ON script_runs(id DESC);
`,
  },
  {
    // 비용 증분 기록: 에이전트별 세션·마지막 누적액 · 과거 비용 재계산의 원래 값(되돌리기용)
    id: 16,
    name: 'cost_increments',
    sql: `
ALTER TABLE agents ADD COLUMN cost_session TEXT;
ALTER TABLE agents ADD COLUMN cost_session_total REAL NOT NULL DEFAULT 0;
CREATE TABLE cost_recalc (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  old REAL NOT NULL,
  new REAL NOT NULL,
  note TEXT,
  at TEXT NOT NULL
);
`,
  },
  {
    // 「시간을 어디에 썼나」 실측(JSON: 첫 수정까지·넘김·줄 대기·도구·모델) — 느린 원인 근거
    id: 17,
    name: 'work_runs_spent',
    sql: `ALTER TABLE work_runs ADD COLUMN spent TEXT;`,
  },
  {
    // 역할 조립: 역할 목록 · 제안의 크기·구성 이유 · 실측의 구성 이름표
    id: 18,
    name: 'role_assembly',
    sql: `
CREATE TABLE role_catalog (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tools TEXT NOT NULL,
  model TEXT NOT NULL,
  mode TEXT NOT NULL,
  prompt TEXT NOT NULL DEFAULT '',
  verify INTEGER NOT NULL DEFAULT 0,
  builtin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
ALTER TABLE proposals ADD COLUMN size TEXT;
ALTER TABLE proposals ADD COLUMN reason TEXT;
ALTER TABLE work_runs ADD COLUMN roles TEXT;
`,
  },
  {
    // 작업 종류(사용자 기준 1인/다인) · 도중 확장 카드
    id: 19,
    name: 'work_type_expand',
    sql: `
ALTER TABLE proposals ADD COLUMN work_type TEXT;
ALTER TABLE proposals ADD COLUMN expand_team_id TEXT;
ALTER TABLE work_runs ADD COLUMN work_type TEXT;
`,
  },
  {
    // 팀 사이 선행 조건(다른 팀 기다림) · 제안 카드의 선행 조건
    id: 20,
    name: 'team_waits',
    sql: `
CREATE TABLE team_waits (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL,
  dep_team_id TEXT,
  dep_proposal_id TEXT,
  project_id TEXT,
  cond TEXT NOT NULL,
  pr_number INTEGER,
  pr_after INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  why TEXT NOT NULL DEFAULT '',
  by TEXT NOT NULL,
  told INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX idx_team_waits_team ON team_waits(team_id, status);
CREATE INDEX idx_team_waits_dep ON team_waits(dep_team_id, status);
ALTER TABLE proposals ADD COLUMN after_teams TEXT;
`,
  },
  {
    // 나누기 정책: 제안의 나눔 판단
    id: 21,
    name: 'proposal_split',
    sql: `ALTER TABLE proposals ADD COLUMN split TEXT;`,
  },
  {
    // 나누기 효과 비교: 그 일을 나눴는지(none/members/teams)·갈래 수·묶음. NULL = 정책이 꺼져 있었거나 판단 기록이 없음
    id: 22,
    name: 'work_runs_split',
    sql: `ALTER TABLE work_runs ADD COLUMN split TEXT;`,
  },
  {
    // 할 일: 지시·스스로 정한 것·결함을 끝까지 따라간다. 번호(#12)는 id 를 그대로 쓴다
    // todo_links·todo_log 는 조직을 따로 갖지 않는다 — 늘 todos 를 거쳐 조직을 확인한다
    id: 23,
    name: 'todos',
    sql: `
CREATE TABLE todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'order',
  basis TEXT,
  title TEXT NOT NULL,
  how TEXT NOT NULL DEFAULT '',
  why TEXT NOT NULL DEFAULT '',
  brief TEXT NOT NULL DEFAULT '',
  area TEXT NOT NULL DEFAULT '',
  options TEXT,
  team_id TEXT,
  state TEXT NOT NULL,
  pos REAL NOT NULL DEFAULT 0,
  urgent INTEGER NOT NULL DEFAULT 0,
  hold INTEGER NOT NULL DEFAULT 0,
  auto INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL DEFAULT '',
  evidence TEXT,
  ack INTEGER NOT NULL DEFAULT 0,
  dev_at TEXT,
  prod_at TEXT,
  by TEXT NOT NULL,
  gone INTEGER NOT NULL DEFAULT 0,
  ext_key TEXT,
  asked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sent_at TEXT,
  started_at TEXT,
  done_at TEXT
);
CREATE INDEX idx_todos_org ON todos(org_id, state, pos);
CREATE INDEX idx_todos_team ON todos(team_id, state);
CREATE UNIQUE INDEX idx_todos_ext ON todos(org_id, ext_key) WHERE ext_key IS NOT NULL;
CREATE TABLE todo_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(todo_id, kind, ref)
);
CREATE INDEX idx_todo_links_ref ON todo_links(kind, ref);
CREATE TABLE todo_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_id INTEGER NOT NULL,
  by TEXT NOT NULL,
  what TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_todo_log_todo ON todo_log(todo_id, id);
ALTER TABLE checklist ADD COLUMN todo_ids TEXT;
`,
  },
  {
    // 개발 확인까지 끝나 운영 배포만 남은 할 일(총괄이 정한다 · dev_at 만으로는 알 수 없다)
    id: 24,
    name: 'todo_prod_left',
    sql: `
ALTER TABLE todos ADD COLUMN prod_left INTEGER NOT NULL DEFAULT 0;
`,
  },
];
