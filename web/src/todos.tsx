/** 할 일 목록 받아 두기(조직마다 · 서버의 rev 가 바뀔 때만 다시)와 내 메시지 밑 표시 */
import { useEffect } from 'react';
import type { StateSnapshot, TodoList, TodoState, TodoView } from '../../shared/types.ts';
import { t } from './i18n.ts';
import { api, box, currentOrg, useBox } from './store.ts';

export const STATE_LABEL: Record<TodoState, string> = { ready: t('시작 전'), sent: t('만드는 중'), doing: t('만드는 중'), check: t('확인 중'), ask: t('답 필요'), done: t('끝남@할 일'), cancelled: t('취소@할 일') };
/** 「확인 중」 가운데 운영 배포만 남은 것 */
export const SHIP_LABEL = t('배포만 남음');
const todos = box<{ org: string; rev: string; list: TodoList } | null>(null);
let asked = '';

/** 옛 서버·엉뚱한 값이면 빈 목록 */
export function normTodos(v: unknown): TodoList {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<TodoList>;
  const items = (Array.isArray(o.items) ? o.items : []).filter((x): x is TodoView => !!x && typeof x === 'object' && typeof (x as TodoView).id === 'number' && (x as TodoView).state in STATE_LABEL)
    .map((x) => ({ ...x, title: String(x.title ?? ''), area: String(x.area ?? ''), chat_ids: Array.isArray(x.chat_ids) ? x.chat_ids : [], prs: Array.isArray(x.prs) ? x.prs : [], options: Array.isArray(x.options) ? x.options : [], steps: x.steps ?? null, result: String(x.result ?? ''), prod_left: x.prod_left === true, now: x.now ?? null }));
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

/** 결과 글을 한 줄로(결론 표시·마크다운 기호를 걷고 첫 줄만) */
export const oneLine = (s: string) => (s.split('\n').map((l) => l.replace(/[*`]/g, '').replace(/^\s*(?:[-#>]+\s*)?/, '').replace(/^(?:결론|Conclusion)\s*[:：]\s*/i, '').trim()).find(Boolean) ?? '');
/**
 * 보냈거나 만드는 중이거나 확인 중인 할 일의 「지금 상태」. 서버가 아는 사실(배포 중·재시작 대기) → 팀이 멈춘 이유 → 결과 글 순서로 보이고,
 * 없으면 상태 이름만. 「바로 안 보낸 이유」(why)는 옛말이라 여기 쓰지 않는다(펼치면 보인다).
 */
export function nowText(x: TodoView, tm: { held: string | null; busy: string | null } | null): string {
  const fact = x.now === 'prod_deploy' ? t('운영 배포 중') : x.now === 'dev_deploy' ? t('dev 배포 중') : x.now === 'restart' ? t('서버를 다시 시작하면 반영됨') : null;
  const held = x.state === 'check' ? null : tm?.held ?? null;
  const own = (x.old_result ? '' : oneLine(x.result)) || (fact || held ? '' : x.prod_left ? t('운영에 올리면 끝') : x.state === 'doing' ? x.steps?.now ?? tm?.busy ?? t('만드는 중') : x.state === 'sent' && !x.team_id && x.how ? x.how : x.state === 'sent' ? t('팀에 보냄') : STATE_LABEL[x.state]);
  return [fact, held, own].filter(Boolean).join(' · ');
}
/** 메시지에서 나온 할 일(안 끝난 것부터) */
export function marksOf(list: TodoList | null | undefined, chatId: number): TodoView[] {
  const live = (x: TodoView) => (x.state === 'done' ? 1 : x.state === 'cancelled' ? 2 : 0);
  return (list?.items ?? []).filter((x) => x.chat_ids.includes(chatId)).sort((a, b) => live(a) - live(b) || a.id - b.id);
}
/** 「할 일 1 · 만드는 중」 · 여러 개면 개수와 남은 수 */
export function markText(xs: TodoView[], list: TodoList | null): string {
  if (xs.length === 1) {
    const x = xs[0]!;
    if (x.state !== 'ready') return t('할 일 1 · {state}', { state: x.state === 'check' && x.prod_left ? SHIP_LABEL : STATE_LABEL[x.state] });
    const n = (list?.items ?? []).filter((i) => i.state === 'ready').findIndex((i) => i.id === x.id) + 1;
    return t('할 일 1 · 시작 전 {n}번째', { n });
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
