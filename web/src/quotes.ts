/**
 * 「이 답변에 이어서 질문」 — 인용.
 * 인용 칩은 입력창(초안 키: 총괄은 po:<조직>, 팀은 team:<팀>)마다 따로 남기고, 보내면 지운다.
 * 보낼 때 메시지 앞에 붙는 형식(총괄·팀이 어떤 답의 어느 부분을 묻는지 알 수 있게):
 *   > 인용(#c123 · 12-04 10:32 · 총괄)
 *   > 인용한 글 …
 *
 *   이어서 묻는 말
 * 기록에서는 이 머리를 알아보고 인용 상자로 보여 준다(누르면 원문으로 스크롤).
 */
export interface QuoteRef { ref: string; at: string; who: string; text: string }
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

const KEY = (k: string) => `hl-quote:${k}`;
const store = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };
export const MAX_QUOTE = 800;

export function loadQuote(k: string | undefined, s: Storage | null = store()): QuoteRef | null {
  if (!k || !s) return null;
  try { return JSON.parse(s.getItem(KEY(k)) ?? 'null') as QuoteRef | null; } catch { return null; }
}
export function saveQuote(k: string | undefined, q: QuoteRef | null, s: Storage | null = store()): void {
  if (!k || !s) return;
  try { if (q) s.setItem(KEY(k), JSON.stringify(q)); else s.removeItem(KEY(k)); } catch { /* 저장 공간 없음 */ }
}

/** 인용할 글 다듬기(빈 줄 줄이고 너무 길면 자름) */
export function trimQuote(text: string): string {
  const t = text.replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > MAX_QUOTE ? `${t.slice(0, MAX_QUOTE)}…` : t;
}

/** 칩에 보일 한 줄 */
export const quoteSummary = (q: QuoteRef): string => (q.text.split('\n').find((l) => l.trim()) ?? '').replace(/[#*>`_]/g, '').trim().slice(0, 80);

/** 보낼 글: 인용 머리 + 인용 + 빈 줄 + 본문 */
export function withQuote(q: QuoteRef | null, body: string): string {
  if (!q) return body;
  const head = `> 인용(${q.ref} · ${q.at} · ${q.who})`;
  const lines = trimQuote(q.text).split('\n').map((l) => `> ${l}`);
  return [head, ...lines, '', body].join('\n');
}

/** 기록의 글에서 인용을 알아본다 → 인용 상자 + 나머지 본문 */
export function parseQuote(body: string): { quote: QuoteRef; rest: string } | null {
  const m = body.match(/^> (?:인용|Quote)\((#[cm]\d+) · ([^·]+?) · ([^)]+)\)\n((?:>.*(?:\n|$))*)\n?([\s\S]*)$/);
  if (!m) return null;
  const text = m[4]!.split('\n').filter((l) => l.startsWith('>')).map((l) => l.replace(/^> ?/, '')).join('\n');
  return { quote: { ref: m[1]!, at: m[2]!.trim(), who: m[3]!.trim(), text }, rest: m[5]! };
}

/** 메시지 요소 id(누르면 그 원문으로) — 총괄 대화 #c<id>, 팀 채널 #m<id> */
export const quoteDomId = (ref: string): string => `q-${ref.slice(1)}`;
