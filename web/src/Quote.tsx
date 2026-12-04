/**
 * 「이 답변에 이어서 질문」 화면 — 메시지 오른쪽 아래 ↩ 단추, 글자를 고르면 「이 부분 질문」, 입력창 위 인용 칩, 기록의 인용 상자.
 * 인용 칩은 입력창(초안 키)마다 따로(quotes.ts). 글자 선택 후 복사(⌘C)는 그대로 된다(단추만 띄운다).
 */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from './i18n.ts';
import { box, useBox } from './store.ts';
import { loadQuote, parseQuote, quoteDomId, quoteSummary, saveQuote, trimQuote, type QuoteRef } from './quotes.ts';
import { RichText } from './ui.tsx';

const rev = box(0);
/** 이 대화의 입력창 초안 키(총괄 po:<조직> · 팀 team:<팀>) */
export const QuoteKey = createContext<string | undefined>(undefined);

export function setQuote(key: string | undefined, q: QuoteRef | null): void {
  if (!key) return;
  saveQuote(key, q);
  rev.set(rev.get() + 1);
  if (q) window.dispatchEvent(new CustomEvent('hl-quote-focus', { detail: key }));
}
export function useQuote(key: string | undefined): QuoteRef | null { useBox(rev); return loadQuote(key); }

const stamp = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
export const makeQuote = (ref: string, createdAt: string, who: string, text: string): QuoteRef => ({ ref, at: stamp(createdAt), who, text: trimQuote(text) });

/** 메시지 오른쪽 아래 단추 묶음(↩ 인용 · 🗑 지우기) */
export function MsgActions({ children }: { children: ReactNode }) { return <span className="msg-acts">{children}</span>; }

/** 메시지 오른쪽 아래 ↩(데스크톱은 올리면 보이고, 휴대폰은 늘 흐리게) */
export function QuoteButton({ q }: { q: QuoteRef }) {
  const key = useContext(QuoteKey);
  if (!key) return null;
  return <button type="button" className="q-btn" title={t('이 답변에 이어서 질문')} aria-label={t('이 답변에 이어서 질문')} onClick={(e) => { e.stopPropagation(); setQuote(key, q); }}>↩</button>;
}

/** 대화 영역: 메시지 안의 글자를 고르면 근처에 「이 부분 질문」 */
export function QuoteSelect({ children }: { children: ReactNode }) {
  const key = useContext(QuoteKey);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number; q: QuoteRef } | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !key) return;
    const check = () => {
      const sel = getSelection();
      const text = sel?.toString().trim() ?? '';
      if (!sel || sel.rangeCount === 0 || !text) { setPos(null); return; }
      const node = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      const msg = node?.closest<HTMLElement>('[data-qref]');
      if (!msg || !el.contains(msg)) { setPos(null); return; }
      const r = sel.getRangeAt(0).getBoundingClientRect();
      const box0 = el.getBoundingClientRect();
      setPos({ x: Math.min(r.right - box0.left, box0.width - 110), y: r.bottom - box0.top + 4, q: makeQuote(msg.dataset.qref!, msg.dataset.qat ?? '', msg.dataset.qwho ?? '', text) });
    };
    const up = () => setTimeout(check, 0);
    const clear = () => { if (!getSelection()?.toString()) setPos(null); };
    el.addEventListener('mouseup', up);
    el.addEventListener('touchend', up);
    document.addEventListener('selectionchange', clear);
    return () => { el.removeEventListener('mouseup', up); el.removeEventListener('touchend', up); document.removeEventListener('selectionchange', clear); };
  }, [key]);
  return (
    <div className="q-sel-wrap" ref={ref}>
      {children}
      {pos && <button type="button" className="q-sel" style={{ left: Math.max(0, pos.x), top: pos.y }} onMouseDown={(e) => e.preventDefault()} onClick={() => { setQuote(key, pos.q); setPos(null); }}>↩ {t('이 부분 질문')}</button>}
    </div>
  );
}

/** 인용할 수 있는 메시지 요소 속성(원문으로 스크롤·선택 인용용) */
export const qAttrs = (ref: string, createdAt: string, who: string) => ({ id: quoteDomId(ref), 'data-qref': ref, 'data-qat': createdAt, 'data-qwho': who });

/** 기록의 글: 인용 머리가 있으면 인용 상자(누르면 원문으로) + 본문 */
export function QuotedText({ text }: { text: string }) {
  const p = parseQuote(text);
  if (!p) return <RichText text={text} />;
  const go = () => {
    const el = document.getElementById(quoteDomId(p.quote.ref));
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('q-flash');
    setTimeout(() => el.classList.remove('q-flash'), 1600);
  };
  return (
    <>
      <button type="button" className="q-box" onClick={go} title={t('원문으로')}>
        <span className="q-box-h">↩ {p.quote.who} · {p.quote.at}</span>
        <span className="q-box-t">{p.quote.text.replace(/\*\*|__|`/g, '').replace(/^\s*[-*]\s+/gm, '· ')}</span>
      </button>
      <RichText text={p.rest} />
    </>
  );
}

/** 입력창 위 인용 칩(첫 줄 요약 + ×) */
export function QuoteChip({ q, onClear }: { q: QuoteRef; onClear: () => void }) {
  return (
    <div className="q-chip">
      <span className="q-chip-i" aria-hidden="true">↩</span>
      <span className="q-chip-t" title={q.text}><b>{q.who}</b> · {quoteSummary(q)}</span>
      <button type="button" className="ci-x q-chip-x" aria-label={t('인용 빼기')} onClick={onClear}>×</button>
    </div>
  );
}
