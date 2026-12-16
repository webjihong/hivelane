/**
 * 이미지 생성(Codex) — 설정 탭(켜기·허용 범위·상한·codex 경로·최근 기록)과 팀 화면의 기록 패널.
 * 팀은 도구 image_generate 로 부르고, 이 맥의 Codex CLI(ChatGPT 구독 로그인)가 그린다.
 */
import { useEffect, useState, type ReactNode } from 'react';
import type { ImageGenConfig, ImageGenRecord, ImageGenView, StateSnapshot } from '../../shared/types.ts';
import { locale, t } from './i18n.ts';
import { act, api, snapshot, toast, useBox } from './store.ts';
import { Section } from './ui.tsx';

const when = (iso: string) => new Date(iso).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const secs = (ms: number) => `${Math.round(ms / 1000)}${t('초')}`;

function Row({ label, sub, htmlFor, children }: { label: string; sub?: string; htmlFor?: string; children: ReactNode }) {
  return <div className="set-row"><label htmlFor={htmlFor}>{label}{sub && <small>{sub}</small>}</label><span className="set-v">{children}</span></div>;
}

function Num({ id, value, min, max, unit, disabled, onSave }: { id: string; value: number; min: number; max: number; unit: string; disabled: boolean; onSave: (v: number) => void }) {
  const [v, setV] = useState(String(value));
  useEffect(() => setV(String(value)), [value]);
  const commit = () => {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || v.trim() === '') { setV(String(value)); return; }
    const c = Math.max(min, Math.min(max, n));
    setV(String(c));
    if (c !== value) onSave(c);
  };
  return <span className="num-field"><input id={id} type="number" min={min} max={max} value={v} disabled={disabled} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') commit(); }} /> <span className="muted">{unit}</span></span>;
}

/** 기록 표(설정 · 팀 화면 공용) */
export function ImageRecords({ rows, teamNames }: { rows: ImageGenRecord[]; teamNames?: Map<string, string> }) {
  if (!rows.length) return <div className="muted">{t('아직 기록이 없습니다.')}</div>;
  return (
    <ul className="ig-recs">
      {rows.map((r) => (
        <li key={r.id} className={r.ok ? 'ok' : 'bad'}>
          <div className="ig-rec-h">
            <span className={`chip ${r.ok ? 'st-done' : 'st-failed'}`}>{r.ok ? t('{n}장', { n: r.n_made }) : t('실패')}</span>
            {teamNames && <a href={`#team-${r.team_id}`}>{teamNames.get(r.team_id) ?? r.team_id}</a>}
            <span className="muted">{r.by} · {when(r.at)} · {secs(r.ms)}</span>
          </div>
          <div className="ig-prompt" title={r.prompt}>{r.prompt}</div>
          {r.ok ? <div className="ig-files mono">{r.files.join(' · ')}</div> : <div className="ig-err">{r.error}</div>}
        </li>
      ))}
    </ul>
  );
}

export function ImageGenSection({ snap: scoped, ro }: { snap: StateSnapshot; ro: boolean }) {
  // 이미지 생성은 모든 조직 공통 설정 → 고른 조직만이 아니라 전체 프로젝트·팀을 보여 준다
  const snap = useBox(snapshot) ?? scoped;
  const [v, setV] = useState<ImageGenView | null>(null);
  const [path, setPath] = useState('');
  const load = () => api<ImageGenView>('/api/image-gen').then((x) => { setV(x); setPath(x.config.codexPath ?? ''); }).catch((e: unknown) => toast(e instanceof Error ? e.message : String(e), 'crit'));
  useEffect(() => { void load(); }, [snap.version]);
  const save = (patch: Partial<ImageGenConfig>, msg?: string) => act(async () => { const x = await api<ImageGenView>('/api/image-gen', 'PUT', patch); setV(x); setPath(x.config.codexPath ?? ''); }, msg ?? t('저장했습니다'));
  if (!v) return <Section title={t('이미지 생성(Codex)')}><div className="panel muted">{t('불러오는 중…')}</div></Section>;
  const c = v.config;
  const names = new Map(snap.teams.map((tm) => [tm.id, tm.name]));
  const teams = snap.teams.filter((tm) => tm.state !== 'archived');
  const toggle = (list: string[], id: string, on: boolean) => (on ? [...new Set([...list, id])] : list.filter((x) => x !== id));
  return (
    <Section title={t('이미지 생성(Codex)')} sub={t('팀이 image_generate 도구로 그림을 만듭니다 · 이 맥의 Codex(ChatGPT 구독 로그인) 사용 · API 키 없음')}>
      <div className="set-grid">
        <div className="panel"><h3>{t('사용')}</h3>
          <Row label={t('이미지 생성 켜기')} sub={t('켜면 허용된 팀에 image_generate 도구가 생깁니다(다음 턴부터)')} htmlFor="ig-on">
            <input className="switch" type="checkbox" id="ig-on" disabled={ro} checked={c.enabled} onChange={(e) => void save({ enabled: e.target.checked }, e.target.checked ? t('이미지 생성을 켰습니다') : t('이미지 생성을 껐습니다'))} />
          </Row>
          <Row label={t('오늘 쓴 장수')} sub={t('이 맥 날짜 기준 · 모든 팀 합계')}><b>{v.usedToday}</b> / {c.dailyLimit}{v.running ? <span className="muted"> · {t('지금 생성 중')}({names.get(v.running.teamId) ?? v.running.teamId}){v.queue ? ` · ${t('대기 {n}', { n: v.queue })}` : ''}</span> : null}</Row>
          <Row label={t('하루 상한')} sub={t('모든 팀 합계 · 넘으면 거절')} htmlFor="ig-day"><Num id="ig-day" value={c.dailyLimit} min={0} max={500} unit={t('장')} disabled={ro} onSave={(x) => void save({ dailyLimit: x })} /></Row>
          <Row label={t('호출당 상한')} htmlFor="ig-call"><Num id="ig-call" value={c.perCallMax} min={1} max={8} unit={t('장')} disabled={ro} onSave={(x) => void save({ perCallMax: x })} /></Row>
          <Row label={t('시간 제한')} sub={t('호출 한 번(줄 서서 기다리는 시간 제외)')} htmlFor="ig-to"><Num id="ig-to" value={c.timeoutSec} min={30} max={1800} unit={t('초')} disabled={ro} onSave={(x) => void save({ timeoutSec: x })} /></Row>
          <Row label={t('codex 경로')} sub={v.codexPath ? (/\/\.hivelane\/bin\//.test(v.codexPath) ? t('Hivelane 이 받아 둔 codex 를 씁니다: {p}', { p: v.codexPath }) : t('이 맥에 설치된 codex 를 씁니다: {p} — 따로 받지 않습니다(다른 것을 쓰려면 경로를 적으세요)', { p: v.codexPath })) : c.enabled ? t('공식 배포처(npm)에서 Codex 를 내려받는 중이거나 받지 못했습니다 — 맨 위 안내를 보세요') : t('이 맥에 설치된 codex 가 없습니다 — 켜면 공식 배포처(npm)에서 Codex 를 내려받습니다(약 155MB)')} htmlFor="ig-path">
            <input id="ig-path" className="mono" disabled={ro} value={path} placeholder={t('비우면 자동 감지')} onChange={(e) => setPath(e.target.value)} onBlur={() => { if ((c.codexPath ?? '') !== path.trim()) void save({ codexPath: path.trim() || null }); }} />
          </Row>
        </div>
        <div className="panel"><h3>{t('허용 범위')}</h3>
          <Row label={t('쓸 수 있는 팀')} htmlFor="ig-scope">
            <select id="ig-scope" disabled={ro} value={c.scope} onChange={(e) => void save({ scope: e.target.value as ImageGenConfig['scope'] })}>
              <option value="all">{t('모든 팀')}</option><option value="selected">{t('고른 프로젝트·팀만')}</option>
            </select>
          </Row>
          {c.scope === 'selected' && (
            <div className="ig-pick">
              <b className="small">{t('프로젝트@ig')}</b>
              {snap.projects.map((p) => <label key={p.id} className="ig-chk"><input type="checkbox" disabled={ro} checked={c.projectIds.includes(p.id)} onChange={(e) => void save({ projectIds: toggle(c.projectIds, p.id, e.target.checked) })} /> {p.name}</label>)}
              <b className="small">{t('팀@ig')}</b>
              {teams.map((tm) => <label key={tm.id} className="ig-chk"><input type="checkbox" disabled={ro} checked={c.teamIds.includes(tm.id)} onChange={(e) => void save({ teamIds: toggle(c.teamIds, tm.id, e.target.checked) })} /> {tm.name}</label>)}
            </div>
          )}
          <div className="muted small ig-note">{t('결과는 팀 작업 폴더 안(out_dir)에만 저장되고, Codex 는 읽기 전용으로 돌아 파일을 고치지 못합니다. 한 번에 하나씩 처리하며 한 장에 30초~2분 걸립니다. 사용량은 ChatGPT 구독 한도에서 빠집니다.')}</div>
        </div>
      </div>
      <div className="panel"><h3>{t('최근 기록')}</h3><ImageRecords rows={v.recent} teamNames={names} /></div>
    </Section>
  );
}
