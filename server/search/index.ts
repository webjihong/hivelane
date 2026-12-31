import * as sqliteVec from 'sqlite-vec';
import { bus } from '../bus.ts';
import { offload } from '../db/offload.ts';
import { logger } from '../log.ts';
import { st } from '../i18n.ts';
import type { Store } from '../store.ts';
import type { SearchStatusView } from '../../shared/types.ts';

const log = logger('search');

export interface Hit { source_type: string; source_id: string; project_id: string | null; task_id: string | null; team_id: string | null; created_at: string; text: string; score: number; via: 'fts' | 'like' | 'vector' }

/** 벡터 색인 기록(kv vec_meta) */
interface VecMeta { dim: number; provider?: string; model?: string; lastFullAt?: string; lastFullCount?: number; lastAddAt?: string; lastError?: string | null; lastErrorAt?: string }

type Embedding = ReturnType<Store['getSettings']>['embedding'];

interface IndexedEvent { sourceType: string; sourceId: string; text: string; teamId: string | null; projectId: string | null }

/**
 * 벡터로 만드는 기록. 「바뀐 파일」(source_type file)은 뺀다: 파일 경로와 줄 수뿐이라 뜻으로 찾을 것이 없는데
 * 수십만 건이 쌓여 색인의 95% 를 차지하고, 벡터 검색을 느리게 하고 결과를 경로로 채웠다. 경로는 전문 검색과 find_changes 로 찾는다.
 */
export const VEC_TYPES = "('chat','message','summary','knowledge')";
const TARGETS = `SELECT rowid FROM fts_map WHERE source_type IN ${VEC_TYPES}`;

/** 검색: FTS5(trigram) 기본 + 설정 시 벡터(sqlite-vec). */
const IN_ORG = 'rowid IN (SELECT rowid FROM fts_map WHERE org_id = ? OR org_id IS NULL)';
const ONE_ORG = 'EXISTS (SELECT 1 FROM fts_map m WHERE m.rowid = search_fts.rowid AND (m.org_id = ? OR m.org_id IS NULL))';

export class Search {
  private vecReady = false;
  private dim = 0;
  private queue: IndexedEvent[] = [];
  private draining = false;
  private filling = false;
  private job: { running: boolean; done: number; total: number; error: string | null; startedAt: string } | null = null;

  constructor(private store: Store) {
    try { sqliteVec.load(store.db); this.vecReady = true; } catch (e) { log.warn('sqlite-vec 로드 실패, 벡터 검색 꺼짐', e); }
    const meta = store.getKv<VecMeta | null>('vec_meta', null);
    if (meta && this.vecReady) this.dim = meta.dim;
    bus.on('indexed', (e: IndexedEvent) => { if (e.sourceType !== 'file' && this.enabled()) { this.queue.push(e); void this.drain(); } });
  }

  enabled(): boolean { return this.vecReady && this.store.getSettings().embedding.provider !== 'off'; }

  async embed(texts: string[]): Promise<number[][]> {
    const e = this.store.getSettings().embedding;
    if (e.provider === 'ollama') {
      const r = await fetch(`${e.url.replace(/\/$/, '')}/api/embed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: e.model, input: texts }), signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(st('Ollama 임베딩 실패 {status}', { status: r.status }));
      return ((await r.json()) as { embeddings: number[][] }).embeddings;
    }
    if (e.provider === 'voyage') {
      const key = process.env.VOYAGE_API_KEY;
      if (!key) throw new Error(st('VOYAGE_API_KEY 환경 변수가 없습니다'));
      const r = await fetch('https://api.voyageai.com/v1/embeddings', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify({ model: e.model || 'voyage-3.5', input: texts }), signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(st('Voyage 임베딩 실패 {status}', { status: r.status }));
      return ((await r.json()) as { data: { embedding: number[] }[] }).data.map((d) => d.embedding);
    }
    throw new Error(st('임베딩이 꺼져 있습니다'));
  }

  /**
   * 벡터 한 묶음을 넣는다(있으면 값만 바꾼다). 묶음마다 한 트랜잭션이라 중간에 실패하거나 꺼져도 있던 벡터는 그대로 남는다.
   * vec0 표는 INSERT OR REPLACE 를 받지 않는다. used: 이 벡터를 만든 설정 — 그사이 모델이 바뀌었으면 섞이지 않게 넣지 않는다.
   */
  private putVectors(rowids: (number | undefined)[], vecs: number[][], used: Embedding, reset = false): void {
    const now = this.store.getSettings().embedding;
    if (now.model !== used.model || now.provider !== used.provider) throw new Error(st('색인하는 동안 임베딩 모델이 바뀌어 멈췄습니다. 다시 색인해 주세요'));
    const dim = vecs[0]?.length ?? 0;
    if (!dim || vecs.length !== rowids.length || vecs.some((v) => v.length !== dim)) throw new Error(st('임베딩 결과가 올바르지 않습니다'));
    if (this.dim && this.dim !== dim && !reset) throw new Error(st('벡터 크기가 달라졌습니다. 다시 색인해 주세요'));
    const { db } = this.store;
    db.transaction(() => {
      if (reset) db.exec('DROP TABLE IF EXISTS search_vec');
      if (reset || !this.dim) {
        db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS search_vec USING vec0(embedding float[${dim}])`);
        this.patchMeta({ dim, provider: used.provider, model: used.model }); // 새 표에는 이 모델의 벡터만 있다 → 중간에 꺼져도 나머지는 「빠진 것 채우기」가 잇는다
      }
      const has = db.prepare('SELECT 1 FROM search_vec_rowids WHERE rowid = ?');
      const upd = db.prepare('UPDATE search_vec SET embedding = ? WHERE rowid = ?');
      const ins = db.prepare('INSERT INTO search_vec(embedding, rowid) VALUES (?, ?)');
      vecs.forEach((v, k) => { const id = rowids[k]; if (id !== undefined) (has.get(id) ? upd : ins).run(new Float32Array(v), BigInt(id)); });
    })();
    this.dim = dim;
  }

  private meta(): VecMeta { return this.store.getKv<VecMeta>('vec_meta', { dim: 0 }); }
  private patchMeta(p: Partial<VecMeta>): void { this.store.setKv('vec_meta', { ...this.meta(), ...p }); }

  /** 색인 상태(설정 화면): 기록 수·벡터 수·마지막 색인·모델·오류·진행 중 작업 */
  async status(): Promise<SearchStatusView> {
    const e = this.store.getSettings().embedding;
    const m = this.meta();
    // 수십만 건을 세므로 본 스레드 밖에서(설정 화면이 15초마다 부른다)
    const count = async (sql: string) => { try { return (await offload(this.store.db).all<{ n: number }>(sql))[0]?.n ?? 0; } catch { return 0; } };
    const docs = await count('SELECT count(*) n FROM fts_map');
    const targets = await count(`SELECT count(*) n FROM (${TARGETS})`);
    const vectors = this.vecReady && this.dim ? await count(`SELECT count(*) n FROM (${TARGETS}) WHERE rowid IN (SELECT rowid FROM search_vec_rowids)`) : 0;
    const indexedWith = m.model ? { provider: m.provider ?? null, model: m.model } : null;
    return {
      vecReady: this.vecReady, enabled: this.enabled(), provider: e.provider, model: e.model, dim: this.dim || null,
      docs, targets, vectors, indexedWith, modelMismatch: !!indexedWith && (indexedWith.provider !== e.provider || indexedWith.model !== e.model) && vectors > 0,
      lastFullAt: m.lastFullAt ?? null, lastFullCount: m.lastFullCount ?? null, lastAddAt: m.lastAddAt ?? null,
      lastError: m.lastError ?? null, lastErrorAt: m.lastErrorAt ?? null, job: this.job ? { ...this.job } : null,
    };
  }

  /**
   * 벡터가 빠진 기록만 채운다(임베딩이 잠깐 꺼져 있었을 때 등). 모델이 바뀐 상태면 하지 않는다(전체 다시 색인 몫).
   * 한 번에 limit 건까지.
   */
  async fillMissing(limit = 5000): Promise<number> {
    if (!this.enabled() || this.job?.running || this.draining) return 0;
    const e = this.store.getSettings().embedding;
    const m = this.meta();
    if (m.model && (m.model !== e.model || m.provider !== e.provider)) return 0;
    if (this.filling) return 0;
    this.filling = true;
    let n = 0;
    try {
      const rows = await offload(this.store.db).all<{ rowid: number; text: string }>(`SELECT rowid, text FROM search_fts WHERE rowid IN (${TARGETS}${this.dim ? ' AND rowid NOT IN (SELECT rowid FROM search_vec_rowids)' : ''} ORDER BY rowid LIMIT ?)`, limit);
      for (let i = 0; i < rows.length; i += 32) {
        const batch = rows.slice(i, i + 32);
        const vecs = await this.embed(batch.map((r) => r.text.slice(0, 4000)));
        this.putVectors(batch.map((r) => r.rowid), vecs, e);
        n += batch.length;
      }
    } catch (err) {
      this.patchMeta({ lastError: err instanceof Error ? err.message : String(err), lastErrorAt: new Date().toISOString() });
      return n;
    } finally { this.filling = false; }
    if (n) this.patchMeta({ lastAddAt: new Date().toISOString(), lastError: null, ...(m.model ? {} : { provider: e.provider, model: e.model }) });
    return n;
  }

  /** 다시 색인을 백그라운드로 시작(진행률은 status().job) */
  startReindex(): Promise<SearchStatusView> {
    if (!this.enabled()) throw new Error(st('임베딩이 꺼져 있습니다'));
    if (this.job?.running) return this.status();
    this.job = { running: true, done: 0, total: 0, error: null, startedAt: new Date().toISOString() };
    void this.reindexAll().catch((err) => { if (this.job) this.job = { ...this.job, running: false, error: err instanceof Error ? err.message : String(err) }; });
    return this.status();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length && this.enabled()) {
        const batch = this.queue.splice(0, 16);
        const e = this.store.getSettings().embedding; const m = this.meta();
        if (this.dim && m.model && (m.model !== e.model || m.provider !== e.provider)) continue; // 예전 모델의 벡터와 섞지 않는다(다시 색인할 때 들어간다)
        const rows = batch.map((b) => this.store.db.prepare('SELECT rowid FROM fts_map WHERE source_type = ? AND source_id = ? ORDER BY rowid DESC LIMIT 1').get(b.sourceType, b.sourceId) as { rowid: number } | undefined);
        const vecs = await this.embed(batch.map((b) => b.text.slice(0, 4000)));
        this.putVectors(rows.map((r) => r?.rowid), vecs, e);
        this.patchMeta({ lastAddAt: new Date().toISOString(), lastError: null });
      }
    } catch (e) {
      log.warn('벡터 색인 실패(나중에 「다시 색인」으로 채울 수 있음)', e);
      this.patchMeta({ lastError: e instanceof Error ? e.message : String(e), lastErrorAt: new Date().toISOString() });
      this.queue = [];
    } finally { this.draining = false; }
  }

  /** 지금까지의 기록(바뀐 파일 줄 빼고) 전체를 벡터로 다시 색인. */
  async reindexAll(): Promise<number> {
    if (!this.enabled()) throw new Error(st('임베딩이 꺼져 있습니다'));
    const ids = (await offload(this.store.db).all<{ rowid: number }>(`${TARGETS} ORDER BY rowid`)).map((r) => r.rowid);
    const e = this.store.getSettings().embedding;
    const m = this.meta();
    // 모델이 바뀌었으면 예전 벡터와 섞이지 않게 비우고 시작(차원이 같아도 뜻 공간이 다르다). 새 모델의 첫 묶음이 나온 뒤에 비운다 — 새 모델이 안 되면 예전 것이 남는다
    let reset = !!this.dim && (m.model !== e.model || m.provider !== e.provider);
    if (this.job) this.job.total = ids.length;
    let n = 0;
    try {
      const read = this.store.db.prepare('SELECT rowid, text FROM search_fts WHERE rowid = ?');
      for (let i = 0; i < ids.length; i += 32) {
        const batch = ids.slice(i, i + 32).flatMap((id) => (read.get(id) as { rowid: number; text: string } | undefined) ?? []);
        if (!batch.length) continue;
        const vecs = await this.embed(batch.map((r) => r.text.slice(0, 4000)));
        // 이름은 같은데 벡터 크기가 달라진 모델이면 첫 묶음에서 새 표로
        this.putVectors(batch.map((r) => r.rowid), vecs, e, reset || (n === 0 && !!this.dim && vecs[0]?.length !== this.dim));
        reset = false;
        n += batch.length;
        if (this.job) this.job.done = n;
      }
    } catch (err) {
      this.patchMeta({ lastError: err instanceof Error ? err.message : String(err), lastErrorAt: new Date().toISOString() });
      throw err;
    }
    if (reset) { this.store.db.exec('DROP TABLE IF EXISTS search_vec'); this.dim = 0; this.patchMeta({ dim: 0 }); } // 넣을 기록이 없었다
    this.patchMeta({ provider: e.provider, model: e.model, lastFullAt: new Date().toISOString(), lastFullCount: n, lastError: null });
    if (this.job) this.job = { ...this.job, running: false, done: n };
    return n;
  }

  /** orgId 를 주면 그 조직 기록 + 공통 메모만 */
  async search(q: string, opts: { projectId?: string | null; teamIds?: string[] | null; limit?: number; orgId?: string | null } = {}): Promise<Hit[]> {
    const limit = opts.limit ?? 20;
    const term = q.trim();
    if (!term) return [];
    const filters: string[] = [];
    const args: unknown[] = [];
    if (opts.projectId) { filters.push('project_id = ?'); args.push(opts.projectId); }
    if (opts.teamIds) { filters.push(`team_id IN (${opts.teamIds.map(() => '?').join(',') || "''"})`); args.push(...opts.teamIds); }
    if (opts.orgId) { filters.push(IN_ORG); args.push(opts.orgId); }
    const where = filters.length ? ' AND ' + filters.join(' AND ') : '';
    const hits: (Hit & { rowid?: number })[] = [];
    const db = offload(this.store.db); // 기록이 많으면 몇 초씩 걸린다 — 본 스레드 밖에서
    const words = term.split(/\s+/).filter(Boolean);
    if (words.every((w) => [...w].length >= 3)) {
      const match = words.map((w) => `"${w.replace(/"/g, '""')}"`).join(' ');
      const rows = await db.all<Hit & { rowid: number }>(`SELECT rowid, *, bm25(search_fts) AS score FROM search_fts WHERE search_fts MATCH ?${where} ORDER BY score LIMIT ?`, match, ...args, limit);
      hits.push(...rows.map((r) => ({ ...r, via: 'fts' as const })));
    } else {
      const like = words.map(() => 'text LIKE ?').join(' AND ');
      const rows = await db.all<Hit & { rowid: number }>(`SELECT rowid, *, 0 AS score FROM search_fts WHERE ${like}${where} ORDER BY rowid DESC LIMIT ?`, ...words.map((w) => `%${w}%`), ...args, limit);
      hits.push(...rows.map((r) => ({ ...r, via: 'like' as const })));
    }
    const vm = this.meta();
    const sameModel = !vm.model || (vm.model === this.store.getSettings().embedding.model && vm.provider === this.store.getSettings().embedding.provider);
    if (this.enabled() && this.dim && sameModel) {
      try {
        const [v] = await this.embed([term]);
        if (v && v.length === this.dim) {
          const near = await db.all<{ rowid: number; distance: number }>(`SELECT rowid, distance FROM search_vec WHERE embedding MATCH ? AND k = ? AND rowid IN (${TARGETS}) ORDER BY distance`, new Float32Array(v), limit * 2);
          const seen = new Set(hits.map((h) => `${h.source_type}:${h.source_id}`));
          // 한 건씩 읽으므로 조직 거르기는 그 줄만 본다(IN 이면 건마다 목록 전체를 다시 만들어 몇 초씩 멈췄다)
          const read = this.store.db.prepare(`SELECT rowid, * FROM search_fts WHERE rowid = ?${where.replace(IN_ORG, ONE_ORG)}`);
          for (const n of near) {
            const r = read.get(n.rowid, ...args) as (Hit & { rowid: number }) | undefined;
            if (!r || seen.has(`${r.source_type}:${r.source_id}`)) continue;
            seen.add(`${r.source_type}:${r.source_id}`);
            hits.push({ ...r, score: n.distance, via: 'vector' });
            if (hits.length >= limit * 2) break;
          }
        }
      } catch (e) { log.warn('벡터 검색 실패, 전문 검색 결과만', e); }
    }
    return hits.slice(0, limit * 2).map(({ rowid: _r, ...h }) => ({ ...h, text: h.text.slice(0, 600) }) as Hit);
  }
}
