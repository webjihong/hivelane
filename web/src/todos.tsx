/** 할 일 목록 받아 두기(조직마다 · 서버의 rev 가 바뀔 때만 다시)와 내 메시지 밑 표시 */
import { useEffect } from 'react';
import type { StateSnapshot, TodoList, TodoState, TodoView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { api, box, currentOrg, useBox } from './store.ts';

export const STATE_LABEL: Record<TodoState, string> = { ready: t('보낼 것'), sent: t('보냄'), doing: t('하는 중'), check: t('확인 중'), ask: t('답 필요'), done: t('끝남@할 일'), cancelled: t('취소@할 일') };
const todos = box<{ org: string; rev: string; list: TodoList } | null>(null);
let asked = '';

/** 옛 서버·엉뚱한 값이면 빈 목록 */
export function normTodos(v: unknown): TodoList {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<TodoList>;
  const items = (Array.isArray(o.items) ? o.items : []).filter((x): x is TodoView => !!x && typeof x === 'object' && typeof (x as TodoView).id === 'number' && (x as TodoView).state in STATE_LABEL)
    .map((x) => ({ ...x, title: String(x.title ?? ''), chat_ids: Array.isArray(x.chat_ids) ? x.chat_ids : [], prs: Array.isArray(x.prs) ? x.prs : [], options: Array.isArray(x.options) ? x.options : [], steps: x.steps ?? null }));
  const un = o.unmade && Array.isArray(o.unmade.items) ? o.unmade : { n: 0, items: [] };
  return { items, more: !!o.more, done_total: typeof o.done_total === 'number' ? o.done_total : 0, unmade: un };
}

export function useTodos(snap: Pick<StateSnapshot, 'todosByOrg'>): TodoList | null {
  const org = useBox(currentOrg);
  const cur = useBox(todos);
  const rev = snap.todosByOrg?.[org]?.rev;
  useEffect(() => {
    const key = `${org}|${rev}`;
    if (!rev || asked === key) return;
    asked = key;
    void api<unknown>('/api/todos').then((v) => { if (asked === key) todos.set({ org, rev, list: normTodos(v) }); }).catch(() => { if (asked === key) asked = ''; });
  }, [org, rev]);
  return cur?.org === org ? cur.list : null;
}

/** 메시지에서 나온 할 일(안 끝난 것부터) */
export function marksOf(list: TodoList | null | undefined, chatId: number): TodoView[] {
  const live = (x: TodoView) => (x.state === 'done' ? 1 : x.state === 'cancelled' ? 2 : 0);
  return (list?.items ?? []).filter((x) => x.chat_ids.includes(chatId)).sort((a, b) => live(a) - live(b) || a.id - b.id);
}
/** 「할 일 1 · 하는 중」 · 여러 개면 개수와 남은 수 */
export function markText(xs: TodoView[], list: TodoList | null): string {
  if (xs.length === 1) {
    const x = xs[0]!;
    if (x.state !== 'ready') return t('할 일 1 · {state}', { state: STATE_LABEL[x.state] });
    const n = (list?.items ?? []).filter((i) => i.state === 'ready').findIndex((i) => i.id === x.id) + 1;
    return t('할 일 1 · 보낼 것 {n}번째', { n });
  }
  const left = xs.filter((x) => x.state !== 'done' && x.state !== 'cancelled').length;
  return left ? t('할 일 {n} · 남은 것 {left}', { n: xs.length, left }) : t('할 일 {n} · 모두 끝남', { n: xs.length });
}
export function TodoMark({ id }: { id: number }) {
  const org = useBox(currentOrg);
  const cur = useBox(todos);
  const list = cur?.org === org ? cur.list : null;
  const xs = marksOf(list, id);
  if (!xs.length) return null;
  return <a className="tq-mark" href={`#now/${xs.map((x) => x.id).join(',')}`} title={xs.map((x) => `#${x.id} ${x.title}`).join('\n')}>{markText(xs, list)}</a>;
}
