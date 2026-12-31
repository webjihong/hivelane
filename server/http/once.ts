/**
 * 같은 요청이 두 번 와도 한 번만 처리한다. 화면은 보낼 때마다 열쇠(x-hivelane-key)를 붙이고, 대답을 못 받아 다시 보낼 때 같은 열쇠를 쓴다.
 * 처리한 열쇠는 DB 에도 남겨, 그 사이 서버가 다시 시작돼도 지난번 대답을 돌려준다. 실패한 것은 남기지 않는다(다시 하면 다시 처리).
 */
import type { Context } from 'hono';
import type { Store } from '../store.ts';

const KEEP_MS = 60 * 60_000;
const KEEP_N = 200;
interface Done { k: string; at: number; body: unknown }
const KEY = 'http:once';

export function onceOf(store: Store): (c: Context, scope: string, fn: () => Promise<object>) => Promise<Response> {
  const doing = new Map<string, Promise<object>>();
  return async (c, scope, fn) => {
    const key = c.req.header('x-hivelane-key') ?? '';
    if (!/^[\w-]{8,80}$/.test(key)) return c.json(await fn());
    const k = `${scope} ${key}`;
    const seen = store.getKv<Done[]>(KEY, []).find((x) => x.k === k && Date.now() - x.at < KEEP_MS);
    if (seen) return c.json(seen.body as object);
    let p = doing.get(k);
    if (!p) {
      p = fn().then((body) => {
        store.setKv(KEY, [...store.getKv<Done[]>(KEY, []).filter((x) => Date.now() - x.at < KEEP_MS), { k, at: Date.now(), body }].slice(-KEEP_N));
        return body;
      }).finally(() => doing.delete(k));
      doing.set(k, p);
    }
    return c.json(await p);
  };
}
