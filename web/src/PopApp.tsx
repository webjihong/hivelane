/**
 * 맥 앱의 떠 있는 OS 창 화면(?pop=term&id=… · ?pop=runs) — 메인 화면 대신 그 부품 하나만 그린다.
 * 머리 막대는 창 끌기 영역(신호등 단추 자리 비움), 크기는 OS 창 가장자리로.
 */
import { useEffect, useState } from 'react';
import type { StateSnapshot } from '../../shared/types.ts';
import { desktop, popMode } from './desktop.ts';
import { t } from './i18n.ts';
import { RunsWindow } from './RunPanel.tsx';
import { snapshot, useBox } from './store.ts';
import { TermPane } from './Terminals.tsx';

function PopTerm({ id, snap }: { id: string; snap: StateSnapshot | null }) {
  const v = snap?.terminals?.terminals.find((x) => x.id === id);
  const [onTop, setOnTop] = useState(false);
  useEffect(() => { void desktop?.popState().then((s) => setOnTop(s.onTop)); }, []);
  useEffect(() => { document.title = v?.name ?? 'Terminal'; }, [v?.name]);
  const kind = !v ? '' : v.kind === 'ssh' ? `SSH · ${v.target ?? ''}` : v.kind === 'tunnel' ? t('포트 포워딩') : t('로컬');
  return (
    <div className="pop-win pop-term">
      <div className="pop-h">
        <span className={`tm-dot${v?.alive ? ' live' : ''}`} aria-hidden="true" />
        <b className="pop-name">{v?.name ?? id}</b>
        <span className="pop-kind">{kind}</span>
        <span className="pop-btns">
          <button type="button" className={onTop ? 'on' : ''} title={onTop ? t('모든 앱 위에 항상 표시 끄기') : t('모든 앱 위에 항상 표시')} onClick={() => void desktop?.popTop(!onTop).then(setOnTop)}>📌</button>
          <button type="button" title={t('다시 붙이기(터미널 화면으로)')} onClick={() => void desktop?.popDock(`#terminal/${id}`)}>⇲</button>
          <button type="button" title={t('창 닫기(터미널은 계속 실행)')} onClick={() => void desktop?.popClose()}>×</button>
        </span>
      </div>
      <div className="pop-body">
        {snap && !v ? <div className="muted small" style={{ padding: 12 }}>{t('이 터미널은 닫혔습니다')}</div> : <TermPane id={id} />}
      </div>
    </div>
  );
}

export function PopApp() {
  const snap = useBox(snapshot);
  if (!popMode) return null;
  return popMode.kind === 'term' && popMode.id ? <PopTerm id={popMode.id} snap={snap} /> : <RunsWindow />;
}
