/**
 * 맥 앱의 떠 있는 OS 창 화면(?pop=term&id=… · ?pop=runs) — 메인 화면 대신 그 부품 하나만 그린다.
 * 머리 막대는 창 끌기 영역(신호등 단추 자리 비움), 크기는 OS 창 가장자리로.
 */
import { useEffect, useState } from 'react';
import type { StateSnapshot } from '../../shared/types.ts';
import { Toasts } from './App.tsx';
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
  // 터미널이 이제 없으면(닫힘) 창을 닫는다 — 다음 실행 때 다시 열 목록에서도 빠진다(옛 서버라 터미널 목록이 없으면 판단하지 않음)
  const gone = !!snap?.terminals && !v;
  useEffect(() => { if (!gone) return; const tm = setTimeout(() => void desktop?.popClose(), 1500); return () => clearTimeout(tm); }, [gone]);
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
        {gone ? <div className="muted small" style={{ padding: 12 }}>{t('이 터미널은 닫혔습니다 — 창을 닫습니다')}</div> : <TermPane id={id} />}
      </div>
    </div>
  );
}

/** 전용 화면을 열 수 없을 때(주소에 터미널 id 가 빠짐 등) — 앱 전체 화면 대신 */
export function PopCantOpen() {
  return (
    <div className="pop-win pop-term">
      <div className="pop-h"><b className="pop-name">Hivelane</b><span className="pop-btns"><button type="button" title={t('닫기')} onClick={() => void desktop?.popClose()}>×</button></span></div>
      <div className="pop-body pop-cant">
        <b>{t('이 창을 열 수 없습니다')}</b>
        <span className="muted small">{t('터미널 정보가 빠졌습니다. 터미널 목록에서 ⧉ 로 다시 띄우세요.')}</span>
        <span className="row" style={{ gap: 8 }}>
          <button type="button" className="btn sm" onClick={() => location.reload()}>{t('다시 시도')}</button>
          <button type="button" className="btn sm" onClick={() => void desktop?.popClose()}>{t('닫기')}</button>
        </span>
      </div>
    </div>
  );
}

export function PopApp() {
  const snap = useBox(snapshot);
  // 맥 앱에 「이 창은 전용 화면으로 떴다」 알림(안 오면 앱이 옛 화면으로 보고 앱 안 떠 있는 창으로 바꿈)
  useEffect(() => { if (popMode?.kind === 'term') void desktop?.popReady(); }, []);
  if (!popMode) return null;
  const body = popMode.kind === 'runs' ? <RunsWindow /> : popMode.id ? <PopTerm id={popMode.id} snap={snap} /> : <PopCantOpen />;
  // 「내용이 복사되었습니다」 같은 알림도 이 창에(예전엔 독립 창에 알림 자리가 없어 안 보였음)
  return <>{body}<Toasts /></>;
}
