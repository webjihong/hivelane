import { useState } from 'react';
import type { BgTaskView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { act, api, refreshState } from './store.ts';
import { dur } from './TurnActivity.tsx';

/** 이만큼 넘게 돌면 「오래 도는 중」 표시(서버의 한 번 알림과 같은 기준) */
const LONG_MS = 30 * 60_000;
export const bgList = (v: unknown): BgTaskView[] => (Array.isArray(v) ? v.filter((x): x is BgTaskView => !!x && typeof x === 'object' && typeof (x as BgTaskView).id === 'string') : []);

/** 뒤에서 도는 작업: 설명·명령(비밀값은 서버가 가림)·돈 시간·끄기 */
export function BgTasks({ tasks, stopUrl, now }: { tasks: unknown; stopUrl: (id: string) => string; now: number }) {
  const [busy, setBusy] = useState<string | null>(null);
  const list = bgList(tasks);
  if (!list.length) return null;
  const stop = async (x: BgTaskView) => { setBusy(x.id); await act(async () => { await api(stopUrl(x.id), 'POST', {}); await refreshState(); }, t('껐습니다')); setBusy(null); };
  return (
    <ul className="bg-list">
      {list.map((x) => {
        const ms = now - Date.parse(x.since);
        const cmd = x.command && x.command !== x.description ? x.command : null;
        return (
          <li key={x.id}>
            <div className="bg-main"><span className="bg-desc" title={x.description}>{x.description || x.command}</span>{cmd && <code title={cmd}>{cmd}</code>}
              <span className="muted small">{Number.isFinite(ms) ? dur(Math.max(0, ms)) : ''}{ms > LONG_MS && <span className="warn-t"> · {t('오래 도는 중 · 필요 없으면 끄세요')}</span>}</span></div>
            <button type="button" className="btn" disabled={busy === x.id} aria-label={t('{what} 끄기', { what: x.description || x.command || '' })} onClick={() => void stop(x)}>{busy === x.id ? t('끄는 중') : t('끄기')}</button>
          </li>
        );
      })}
    </ul>
  );
}
