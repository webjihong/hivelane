/**
 * 총괄이 일하는 동안의 「생각 중」 카드와, 끝난 뒤 답 위에 남는 「행동 n개 · 1분 12초」 한 줄.
 * 도구 원래 이름(mcp__hivelane__archive_team …)은 shared/toolNames.ts 로 사람 말(「팀 정리」)로 바꿔 보여 준다.
 */
import { useState } from 'react';
import type { PoActivity, TurnActivity, TurnStep } from '../../shared/types.ts';
import { toolLabel } from '../../shared/toolNames.ts';
import { lang, t } from './i18n.ts';
import { clock, toast, useBox } from './store.ts';
import { copyText } from './copy.ts';
import { groupSteps, stepMs, stepState, tenths } from './stepGroup.ts';
import { normActivity, normSteps, normTurnActivity } from './compat.ts';

/** 걸린 시간 「24초」 「1분 12초」 */
export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? t('{s}초', { s }) : t('{m}분 {s}초', { m: Math.floor(s / 60), s: s % 60 });
}
/** 행동 하나 걸린 시간: 10초 아래는 0.1초 단위(「0.3초」) */
export function stepDur(ms: number): string { const d = tenths(ms); return d != null ? t('{s}초', { s: d }) : dur(ms); }
const name = (tool: unknown) => toolLabel(String(tool ?? '?'))[lang];
/** 표시 제목(서버가 만든 대상 포함 제목 · 없으면 도구 이름) */
export const stepName = (s: TurnStep): string => s.title?.trim() || name(s.tool);
const stState = stepState;
const msOf = stepMs;

function StepRow({ s, now }: { s: TurnStep; now: number }) {
  const [open, setOpen] = useState(false);
  const st = stState(s);
  const ms = msOf(s, now);
  const title = stepName(s);
  return (
    <li className={`ta-step ${st}`}>
      <div className="ta-row" title={s.detail ?? title}>
        <span className="ta-dot" aria-label={st === 'run' ? t('진행 중') : st === 'ok' ? t('끝남') : t('실패')} />
        <span className="ta-ico" aria-hidden="true">{toolLabel(String(s.tool)).icon}</span>
        {s.detail ? <button type="button" className="ta-name ta-link" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{title}</button> : <span className="ta-name">{title}</span>}
        <span className="ta-ms">{st === 'fail' ? t('실패') : stepDur(ms)}</span>
      </div>
      {st === 'fail' && s.err && <div className="ta-err">{s.err}</div>}
      {open && s.detail && (
        <div className="ta-detail">
          <code>{s.detail}</code>
          <button type="button" className="ta-link" onClick={() => void copyText(s.detail).then((r) => toast(r === 'ok' ? t('복사했습니다') : t('복사하지 못했습니다'), r === 'ok' ? 'good' : 'crit'))}>{t('복사')}</button>
        </div>
      )}
    </li>
  );
}

function GroupRow({ g, now }: { g: TurnStep[]; now: number }) {
  const [open, setOpen] = useState(false);
  const ms = g.reduce((n, s) => n + msOf(s, now), 0);
  return (
    <li className="ta-step ok ta-group">
      <div className="ta-row">
        <span className="ta-dot" aria-label={t('끝남')} />
        <span className="ta-ico" aria-hidden="true">{toolLabel(String(g[0]!.tool)).icon}</span>
        <button type="button" className="ta-name ta-link" aria-expanded={open} onClick={() => setOpen((v) => !v)} title={g.map(stepName).join('\n')}>{name(g[0]!.tool)} ×{g.length} {open ? '▴' : '▾'}</button>
        <span className="ta-ms">{stepDur(ms)}</span>
      </div>
      {open && <ol className="ta-tl ta-sub">{g.map((s, i) => <StepRow key={`${s.at}-${i}`} s={s} now={now} />)}</ol>}
    </li>
  );
}

/** 행동 타임라인(묶은 줄 최대 6개 + 더 보기) */
export function Timeline({ steps: raw, now, total }: { steps: TurnStep[]; now: number; total?: number }) {
  const [all, setAll] = useState(false);
  const steps = normSteps(raw);
  const groups = groupSteps(steps);
  const shown = all ? groups : groups.slice(-6);
  const shownN = shown.reduce((n, g) => n + g.length, 0);
  const hidden = (total ?? steps.length) - shownN;
  return (
    <ol className="ta-tl">
      {hidden > 0 && !all && <li className="ta-more"><button type="button" className="ta-link" onClick={() => setAll(true)}>{t('이전 행동 {n}개 더 보기', { n: hidden })}</button></li>}
      {shown.map((g, i) => (g.length > 1 ? <GroupRow key={`${g[0]!.at}-g${i}`} g={g} now={now} /> : <StepRow key={`${g[0]!.at}-${i}`} s={g[0]!} now={now} />))}
    </ol>
  );
}

/** 일하는 중: 「생각 중 ··· 24초」 + 지금 하는 일(총괄이 알린 것 / 지금 도구) + 남은 예상 + 행동 n ▾ */
export function ThinkingCard({ a: raw }: { a: PoActivity | null | unknown }) {
  const now = useBox(clock);
  // 옛 서버(재시작 전)는 steps 없이 다른 모양을 보낸다 → 정규화(모르면 기본 「생각 중」만)
  const a = normActivity(raw);
  const [open, setOpen] = useState(false);
  const head = (
    <div className="ta-h">
      <span>{t('생각 중')}</span><span className="typing" aria-hidden="true"><span /><span /><span /></span>
      {a && Number.isFinite(Date.parse(a.since)) && <span className="ta-time">{dur(now - Date.parse(a.since))}</span>}
    </div>
  );
  if (!a) return <div className="c po thinking ta-card" role="status">{head}</div>;
  const p = a.progress;
  const running = [...a.steps].reverse().find((s) => s.end == null);
  const doing = p?.doing ?? (running ? stepName(running) : a.steps.length ? stepName(a.steps[a.steps.length - 1]!) : null);
  const icon = p ? '📍' : running ? toolLabel(String(running.tool)).icon : null;
  const left = p?.eta_min != null && Number.isFinite(Date.parse(p.at)) ? p.eta_min - (now - Date.parse(p.at)) / 60_000 : null;
  return (
    <div className="c po thinking ta-card" role="status" aria-live="polite">
      {head}
      {doing && (
        <div className="ta-doing">
          {icon && <span className="ta-ico" aria-hidden="true">{icon}</span>}
          <span className="ta-name">{doing}</span>
          {left != null && <span className="ta-left">{left > 0.5 ? t('약 {n}분 남음', { n: Math.max(1, Math.round(left)) }) : t('예상보다 늦어짐')}</span>}
        </div>
      )}
      {a.total > 0 && (
        <button type="button" className="ta-link ta-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {t('행동 {n}', { n: a.total })} {open ? '▴' : '▾'}
        </button>
      )}
      {open && <Timeline steps={a.steps} now={now} total={a.total} />}
    </div>
  );
}

/** 끝난 답 위 한 줄: 「⚙ 행동 n개 · 1분 12초 ▾」(누르면 타임라인) */
export function ActivitySummary({ act: raw }: { act: TurnActivity | null | unknown }) {
  const [open, setOpen] = useState(false);
  const act = normTurnActivity(raw);
  if (!act) return null;
  const failed = act.steps.filter((s) => s.ok === false).length;
  return (
    <div className="ta-sum">
      <button type="button" className="ta-link" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {t('행동 {n}개 · {time}', { n: act.count, time: dur(act.ms) })}{failed > 0 && <span className="ta-fail"> · {t('실패 {n}', { n: failed })}</span>} {open ? '▴' : '▾'}
      </button>
      {open && <Timeline steps={act.steps} now={Date.now()} total={act.count} />}
    </div>
  );
}
