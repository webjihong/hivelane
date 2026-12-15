/**
 * 총괄이 일하는 동안의 「생각 중」 카드와, 끝난 뒤 답 위에 남는 「행동 n개 · 1분 12초」 한 줄.
 * 도구 원래 이름(mcp__hivelane__archive_team …)은 shared/toolNames.ts 로 사람 말(「팀 정리」)로 바꿔 보여 준다.
 */
import { useState } from 'react';
import type { PoActivity, TurnActivity, TurnStep } from '../../shared/types.ts';
import { toolLabel } from '../../shared/toolNames.ts';
import { lang, t } from './i18n.ts';
import { clock, useBox } from './store.ts';
import { normActivity, normSteps, normTurnActivity } from './compat.ts';

/** 걸린 시간 「24초」 「1분 12초」 */
export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? t('{s}초', { s }) : t('{m}분 {s}초', { m: Math.floor(s / 60), s: s % 60 });
}
const name = (tool: unknown) => toolLabel(String(tool ?? '?'))[lang];

/** 행동 타임라인(최대 5개 + 더 보기) */
function Timeline({ steps: raw, now, total }: { steps: TurnStep[]; now: number; total?: number }) {
  const [all, setAll] = useState(false);
  const steps = normSteps(raw);
  const shown = all ? steps : steps.slice(-5);
  const hidden = (total ?? steps.length) - shown.length;
  return (
    <ol className="ta-tl">
      {hidden > 0 && !all && <li className="ta-more"><button type="button" className="ta-link" onClick={() => setAll(true)}>{t('이전 행동 {n}개 더 보기', { n: hidden })}</button></li>}
      {shown.map((s, i) => {
        const st = s.end == null ? 'run' : s.ok ? 'ok' : 'fail';
        const ms = ((s.end ? Date.parse(s.end) : now) - Date.parse(s.at)) || 0;
        return (
          <li key={`${s.at}-${i}`} className={`ta-step ${st}`}>
            <span className="ta-dot" aria-label={st === 'run' ? t('진행 중') : st === 'ok' ? t('끝남') : t('실패')} />
            <span className="ta-ico" aria-hidden="true">{toolLabel(String(s.tool)).icon}</span>
            <span className="ta-name">{name(s.tool)}</span>
            <span className="ta-ms">{st === 'run' ? dur(ms) : st === 'fail' ? t('실패') : dur(ms)}</span>
          </li>
        );
      })}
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
  const doing = p?.doing ?? (running ? name(running.tool) : a.steps.length ? name(a.steps[a.steps.length - 1]!.tool) : null);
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
