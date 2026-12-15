/**
 * 떠 있는 터미널 창 — 터미널 목록의 ⧉(또는 단축키)로 띄우면 AI·다른 화면으로 옮겨도 계속 보이고 입력할 수 있다.
 * 같은 세션(tmux)에 그대로 붙는다(새 셸 아님). 머리 막대로 이동, 왼쪽·위 가장자리·왼쪽 위 모서리로 크기(공통 부품),
 * 터미널별 위치·크기 저장. 버튼: 최소화(아래 칩) · 다시 붙이기(터미널 화면으로) · 닫기(창만 · 터미널은 계속). 휴대폰은 없음.
 */
import { useEffect, useState } from 'react';
import type { StateSnapshot, TerminalView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { ResizeHandles } from './Resizable.tsx';
import { go, useBox } from './store.ts';
import { closeFloat, fitWin, floats, focusFloat, minimizeFloat, moveFloat, pruneFloats, type FloatWin } from './termFloat.ts';
import { TermPane } from './Terminals.tsx';
import { panes } from './termTools.tsx';

const kindLabel = (v: TerminalView | undefined) => (!v ? '' : v.kind === 'ssh' ? `SSH · ${v.target ?? ''}` : v.kind === 'tunnel' ? t('포트 포워딩') : t('로컬'));

function Win({ f, v }: { f: FloatWin; v: TerminalView | undefined }) {
  const [vw, setVw] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => { const r = () => setVw({ w: window.innerWidth, h: window.innerHeight }); addEventListener('resize', r); return () => removeEventListener('resize', r); }, []);
  const g = fitWin(f, vw.w, vw.h);
  const focus = () => { focusFloat(f.id); setTimeout(() => panes.get(f.id)?.term.focus(), 0); };
  // 머리 막대로 끌어 옮기기(오른쪽·아래 거리로 저장)
  const startMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    const el = e.currentTarget; el.setPointerCapture(e.pointerId);
    const win = el.closest<HTMLElement>('.tf-win')!;
    const sx = e.clientX; const sy = e.clientY; const r0 = g.right; const b0 = g.bottom;
    let right = r0; let bottom = b0;
    document.body.classList.add('tf-moving');
    const move = (ev: PointerEvent) => {
      right = Math.min(Math.max(0, r0 - (ev.clientX - sx)), window.innerWidth - g.w);
      bottom = Math.min(Math.max(0, b0 - (ev.clientY - sy)), window.innerHeight - g.h);
      win.style.right = `${right}px`; win.style.bottom = `${bottom}px`;
    };
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); document.body.classList.remove('tf-moving'); moveFloat(f.id, { right: Math.round(right), bottom: Math.round(bottom) }); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
  };
  return (
    <div className="tf-win" data-term={f.id} style={{ right: g.right, bottom: g.bottom, zIndex: 80 + (f.z % 1000), ['--tf-w' as string]: `${g.w}px`, ['--tf-h' as string]: `${g.h}px` } as React.CSSProperties}
      onPointerDownCapture={() => { if (floats.get().reduce((m, x) => Math.max(m, x.z), 0) !== f.z) focusFloat(f.id); }} role="dialog" aria-label={t('떠 있는 터미널: {name}', { name: v?.name ?? f.id })}>
      <ResizeHandles wVar="--tf-w" hVar="--tf-h" target={(h) => { const w = h.closest<HTMLElement>('.tf-win'); return w ? { varEl: w, box: w } : null; }}
        onSave={(w, h) => moveFloat(f.id, { ...(w != null ? { w } : {}), ...(h != null ? { h } : {}) })} onReset={() => moveFloat(f.id, { w: 720, h: 420 })} />
      <div className="tf-h" onPointerDown={startMove} onDoubleClick={() => minimizeFloat(f.id)} title={t('끌어서 옮기기 · 두 번 누르면 접기')}>
        <span className={`tm-dot${v?.alive ? ' live' : ''}`} aria-hidden="true" />
        <b className="tf-name">{v?.name ?? f.id}</b>
        <span className="tf-kind">{kindLabel(v)}</span>
        <span className="tf-btns">
          <button type="button" title={t('접기(아래 칩으로)')} aria-label={t('접기')} onClick={() => minimizeFloat(f.id)}>—</button>
          <button type="button" title={t('다시 붙이기(터미널 화면으로)')} aria-label={t('다시 붙이기')} onClick={() => { closeFloat(f.id); go(`#terminal/${f.id}`); }}>⇲</button>
          <button type="button" title={t('창 닫기(터미널은 계속 실행)')} aria-label={t('창 닫기')} onClick={() => closeFloat(f.id)}>×</button>
        </span>
      </div>
      <div className="tf-body" onMouseDown={focus}>
        {v ? <TermPane id={f.id} /> : <div className="muted small" style={{ padding: 12 }}>{t('이 터미널은 닫혔습니다')}</div>}
      </div>
    </div>
  );
}

/** 앱에 한 번(맥 화면만): 떠 있는 창들 + 접힌 창 칩(왼쪽 아래 — 실행 패널 칩은 오른쪽 아래) */
export function TermFloats({ snap }: { snap: StateSnapshot }) {
  const list = useBox(floats);
  const terms = snap.terminals?.terminals ?? [];
  const known = !!snap.terminals;
  useEffect(() => { if (known) pruneFloats(new Set(terms.map((x) => x.id))); }, [known, terms.map((x) => x.id).join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!list.length) return null;
  const byId = new Map(terms.map((x) => [x.id, x]));
  const mins = list.filter((f) => f.min);
  return (
    <>
      {list.filter((f) => !f.min).map((f) => <Win key={f.id} f={f} v={byId.get(f.id)} />)}
      {mins.length > 0 && (
        <div className="tf-chips">
          {mins.map((f) => <button key={f.id} type="button" className="rp-chip" onClick={() => { focusFloat(f.id); setTimeout(() => panes.get(f.id)?.term.focus(), 50); }} title={t('펼치기')}>⧉ {byId.get(f.id)?.name ?? f.id}</button>)}
        </div>
      )}
    </>
  );
}
