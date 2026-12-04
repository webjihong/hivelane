/**
 * 채팅 메시지 완전 삭제 화면 — 메시지의 ↩ 옆 🗑(휴대폰은 늘 흐리게) → 메뉴(이 메시지 / 여기부터 아래 전부 / 선택에 추가),
 * 여러 개 고르면 대화 위에 「N개 선택 · 지우기」 띠. 확인 창은 「완전히 지웁니다. 되돌릴 수 없습니다」 + 남는 곳 안내.
 */
import { createContext, useContext, useState, type ReactNode } from 'react';
import { t } from './i18n.ts';
import { act, api, toast } from './store.ts';

interface PurgeCtxV { src: 'po' | 'team'; selected: Set<number>; toggle: (id: number) => void; clear: () => void; done: () => void }
const PurgeCtx = createContext<PurgeCtxV | null>(null);

interface Result { deleted: number; files: number; sessions: { agent_id: string; applied: boolean }[]; scrubbed: number }

const CONFIRM = () => t('완전히 지웁니다. 되돌릴 수 없습니다.\n\n대화·검색·요약에서 지우고, 총괄·팀의 AI 기억(세션)도 비워 다음 답부터 새로 시작합니다(지금 일하는 중이면 그 턴이 끝난 뒤).\n\n남는 곳: 기존 백업 파일 · 이미 보낸 슬랙·푸시 알림 · 다른 조직에 이미 전달된 회신 · git 커밋에 들어간 내용');

async function purge(body: { items?: { src: 'po' | 'team'; id: number }[]; from?: { src: 'po' | 'team'; id: number } }, n: number | null, done: () => void): Promise<void> {
  const head = n == null ? t('이 메시지부터 아래 전부') : t('{n}개 메시지', { n });
  if (!confirm(`${head}\n\n${CONFIRM()}`)) return;
  const r = await act(() => api<Result>('/api/messages/purge', 'POST', body));
  if (!r) return;
  const later = r.sessions.some((s) => !s.applied);
  toast(t('{n}건을 완전히 지웠습니다{later}', { n: r.deleted, later: later ? ` · ${t('AI 기억은 지금 턴이 끝나면 비웁니다')}` : '' }), 'good');
  done();
}

/** 대화 하나(총괄 대화 / 팀 채널)를 감싸 선택 상태·선택 띠를 둔다 */
export function PurgeScope({ src, done, children }: { src: 'po' | 'team'; done: () => void; children: ReactNode }) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const v: PurgeCtxV = {
    src, selected, done,
    toggle: (id) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; }),
    clear: () => setSelected(new Set()),
  };
  return <PurgeCtx.Provider value={v}>{children}</PurgeCtx.Provider>;
}

/** 대화 위: 고른 메시지 지우기 띠 */
export function PurgeBar() {
  const c = useContext(PurgeCtx);
  if (!c || !c.selected.size) return null;
  const ids = [...c.selected];
  return (
    <div className="pg-del-bar" role="status">
      <span>{t('{n}개 선택됨', { n: ids.length })}</span>
      <button type="button" className="btn danger" onClick={() => void purge({ items: ids.map((id) => ({ src: c.src, id })) }, ids.length, () => { c.clear(); c.done(); })}>🗑 {t('완전히 지우기')}</button>
      <button type="button" className="btn" onClick={c.clear}>{t('취소')}</button>
    </div>
  );
}

/** 메시지 오른쪽 아래 🗑 → 메뉴 */
export function PurgeButton({ id }: { id: number }) {
  const c = useContext(PurgeCtx);
  const [open, setOpen] = useState(false);
  if (!c) return null;
  const on = c.selected.has(id);
  const close = () => setOpen(false);
  return (
    <span className={`del-wrap${on ? ' on' : ''}`}>
      <button type="button" className="q-btn del-btn" title={t('메시지 지우기')} aria-label={t('메시지 지우기')} aria-expanded={open} onClick={(e) => { e.stopPropagation(); if (c.selected.size) { c.toggle(id); return; } setOpen((v) => !v); }}>{on ? '✓' : '🗑'}</button>
      {open && (
        <span className="del-menu" role="menu" onMouseLeave={close}>
          <button type="button" role="menuitem" onClick={() => { close(); void purge({ items: [{ src: c.src, id }] }, 1, c.done); }}>{t('이 메시지 지우기')}</button>
          <button type="button" role="menuitem" onClick={() => { close(); void purge({ from: { src: c.src, id } }, null, c.done); }}>{t('여기부터 아래 전부 지우기')}</button>
          <button type="button" role="menuitem" onClick={() => { close(); c.toggle(id); }}>{t('여러 개 고르기')}</button>
        </span>
      )}
    </span>
  );
}

/** 선택된 메시지 표시용 클래스 */
export function usePurgeSelected(id: number): boolean { return !!useContext(PurgeCtx)?.selected.has(id); }
