/**
 * 진행률 바 — 팀 머리(큰 바 + 단계 목록), 총괄 화면 「진행 중 N」 띠, 사이드바 얇은 바, 전체 보기 「가장 늦은 팀」.
 * 서버가 준 값(at 시각 기준)에서 일하는 중이면 흐른 시간만큼 화면에서 이어서 보간한다(같은 계산 함수).
 */
import { useState } from 'react';
import { computeProgress, type ProgPhase } from '../../shared/progress.ts';
import type { TeamProgressView, TeamView } from '../../shared/types.ts';
import { onWait, waitOne } from './chan.ts';
import { t } from './i18n.ts';
import { clock, useBox } from './store.ts';
import { costShown } from './ui.tsx';

export interface Live { pct: number; phase: ProgPhase; current: number | null; remaining: number | null; step: string | null }

/** 지금 시각의 진행률(서버 값 + 일하는 중이면 흐른 시간) */
export function live(p: TeamProgressView, now: number): Live {
  const drift = p.phase === 'run' ? Math.min(Math.max(0, now - p.at), 30 * 60_000) : 0;
  const steps = Array.isArray(p.steps) ? p.steps : [];
  const o = computeProgress({ steps, activeMs: (p.active_ms ?? 0) + drift, shown: p.shown, reported: p.reported, phase: p.phase });
  return { pct: o.pct, phase: p.phase, current: o.current, remaining: o.remainingMin, step: o.current != null ? steps[o.current]?.text ?? null : p.note };
}

/** 총괄 띠·사이드바에 올릴 팀: 진행 중이고 보여 줄 만한 일(AI 예상 10분 이상 또는 실제 10분 넘게) */
export const inProgress = (tm: TeamView): boolean => !!tm.progress && !tm.progress.done_at && tm.progress.worthy && !['done', 'failed', 'archived'].includes(tm.state);

const PHASE: Record<ProgPhase, { label: string; icon: string }> = {
  run: { label: '일하는 중', icon: '▶' },
  wait: { label: '사람 기다림', icon: '✋' },
  paused: { label: '멈춤', icon: '⏸' },
  queued: { label: '대기열', icon: '…' },
  done: { label: '완료', icon: '✓' },
};
const phaseLabel = (p: ProgPhase, tm?: TeamView) => (p === 'paused' && tm && onWait(tm) ? t('다른 팀 기다림') : t(PHASE[p].label));

export function Bar({ pct, phase, size = 'm' }: { pct: number; phase: ProgPhase; size?: 's' | 'm' | 'l' }) {
  return (
    <span className={`pg-bar ${size} ${phase}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={`${pct}% · ${phaseLabel(phase)}`}>
      <span className="pg-fill" style={{ width: `${pct}%` }} />
    </span>
  );
}

const remainText = (n: number | null) => (n == null ? '' : t('남은 AI 약 {n}분', { n }));

/** 팀 채널 머리 아래: 큰 바 + 단계 목록(체크·진행 중·예상 분) */
export function TeamProgress({ tm }: { tm: TeamView }) {
  const now = useBox(clock);
  const [open, setOpen] = useState(false);
  const p = tm.progress;
  // 끝난 일은 30분 동안만 「완료」로 보여 준다
  if (!p || !p.worthy || (p.done_at && now - Date.parse(p.done_at) > 30 * 60_000)) return null;
  const l = live(p, now);
  const est = p.est_total_min;
  return (
    <div className={`pg-team ${l.phase}`}>
      <button type="button" className="pg-team-h" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="pg-ph" title={phaseLabel(l.phase, tm)}>{PHASE[l.phase].icon}</span>
        <b className="pg-pct">{l.pct}%</b>
        <Bar pct={l.pct} phase={l.phase} size="l" />
        <span className="pg-meta">
          {l.phase === 'done' ? t('완료') : <>{phaseLabel(l.phase, tm)}{l.remaining != null && <> · {remainText(l.remaining)}</>}</>}
        </span>
        <span className="pg-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      <div className="pg-sub">
        {l.phase !== 'done' && l.step && <span className="pg-now">{t('지금: {step}', { step: l.step })}</span>}
        {est != null && <span className="muted">{p.provisional && <span className="pg-guess" title={t('계획에 예상이 빠진 단계를 과거 실측(없으면 단계당 5분)으로 채운 값')}>{t('임시 예상')}</span>}{t('AI 작업 약 {n}분', { n: est })}{p.est_cost != null && costShown() ? ` · ${t('예상 비용 ${c}', { c: p.est_cost.toFixed(2) })}` : ''}{p.wait_min ? ` + ${t('사람 기다림 {n}분', { n: p.wait_min })}` : ''}</span>}
      </div>
      {open && Array.isArray(p.steps) && p.steps.length > 0 && (
        <ol className="pg-steps">
          {p.steps.map((s, i) => (
            <li key={i} className={s.done ? 'done' : i === l.current ? 'cur' : ''}>
              <span className="pg-ck" aria-hidden="true">{s.done ? '✓' : i === l.current ? '▶' : '○'}</span>
              <span className="pg-st">{s.text}</span>
              {s.est_min != null && <span className="pg-est">{t('{n}분', { n: Math.round(s.est_min) })}</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

const ORDER: Record<ProgPhase, number> = { wait: 0, paused: 1, run: 2, queued: 3, done: 4 };
const MAX_ROWS = 5;

/** 총괄 화면: 접히는 「진행 중 N」 띠 — 사람 기다림을 맨 위로, 누르면 그 팀 화면 */
export function ProgressStrip({ teams }: { teams: TeamView[] }) {
  const now = useBox(clock);
  const [open, setOpen] = useState(() => { try { return localStorage.getItem('hl.pgstrip') === '1'; } catch { return false; } });
  const [all, setAll] = useState(false);
  const rows = teams.filter(inProgress).map((tm) => ({ tm, l: live(tm.progress!, now) })).sort((a, b) => ORDER[a.l.phase] - ORDER[b.l.phase] || a.l.pct - b.l.pct);
  if (!rows.length) return null;
  const waiting = rows.filter((r) => r.l.phase === 'wait').length;
  const toggle = () => setOpen((v) => { try { localStorage.setItem('hl.pgstrip', v ? '0' : '1'); } catch { /* 저장 못 해도 됨 */ } return !v; });
  const shown = all ? rows : rows.slice(0, MAX_ROWS);
  return (
    <div className={`pg-strip${open ? ' open' : ''}`}>
      <button type="button" className="pg-strip-h" onClick={toggle} aria-expanded={open}>
        <b>{t('진행 중 {n}@prog', { n: rows.length })}</b>
        {waiting > 0 && <span className="pg-wait">✋ {t('사람 기다림 {n}@prog', { n: waiting })}</span>}
        <span className="pg-minis" aria-hidden="true">{rows.slice(0, 12).map((r) => <Bar key={r.tm.id} pct={r.l.pct} phase={r.l.phase} size="s" />)}{rows.length > 12 && <span className="muted">+{rows.length - 12}</span>}</span>
        <span className="pg-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="pg-rows">
          {shown.map(({ tm, l }) => (
            <a key={tm.id} className={`pg-row ${l.phase}`} href={`#team-${tm.id}`} title={tm.title || tm.name}>
              <span className="pg-ph" title={phaseLabel(l.phase, tm)}>{PHASE[l.phase].icon}</span>
              <span className="pg-name">{tm.title || tm.name}</span>
              <span className="pg-step muted">{l.phase === 'wait' || onWait(tm) ? phaseLabel(l.phase, tm) : l.step ?? phaseLabel(l.phase, tm)}</span>
              <Bar pct={l.pct} phase={l.phase} />
              <b className="pg-pct">{l.pct}%</b>
              <span className="pg-left muted">{l.remaining != null ? t('{n}분', { n: l.remaining }) : ''}</span>
            </a>
          ))}
          {rows.length > MAX_ROWS && <button type="button" className="pg-more" onClick={() => setAll((v) => !v)}>{all ? t('접기') : t('+{n} 더', { n: rows.length - MAX_ROWS })}</button>}
        </div>
      )}
    </div>
  );
}

/** 사이드바 팀 줄 아래 얇은 바 */
export function MiniProgress({ tm }: { tm: TeamView }) {
  const now = useBox(clock);
  if (!inProgress(tm)) return null;
  const l = live(tm.progress!, now);
  return <span className="pg-side"><Bar pct={l.pct} phase={l.phase} size="s" /></span>;
}

/** 전체 보기 조직 카드: 진행 중 팀 중 가장 늦은 팀(진행률이 가장 낮은 팀) */
export function slowest(teams: TeamView[], now: number): { tm: TeamView; l: Live } | null {
  const rows = teams.filter(inProgress).map((tm) => ({ tm, l: live(tm.progress!, now) }));
  if (!rows.length) return null;
  return rows.sort((a, b) => a.l.pct - b.l.pct)[0]!;
}

/** 다른 팀 기다림: 무엇을 기다리는지 · 막혔으면 이유(총괄이 정함) */
export function WaitLines({ tm }: { tm: TeamView }) {
  return (
    <>{(tm.waiting_on ?? []).map((w) => {
      const what = waitOne(w);
      return (
        <div key={w.id} className={`tc-sys${w.blocked ? ' warn' : ''}`}>
          ⏳ {w.team_id ? <a href={`#team-${w.team_id}`}>{t('다른 팀 기다림: {what}', { what })}</a> : t('다른 팀 기다림: {what}', { what })}
          {w.blocked ? ` — ${t('막힘: {why} · 총괄에게 알렸습니다', { why: w.why })}` : ` — ${t('풀리면 자동으로 이어서 합니다')}`}
        </div>
      );
    })}</>
  );
}
