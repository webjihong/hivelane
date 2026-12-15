/**
 * 입력창 초안(쓰다 만 글·첨부) — 입력창(대화)마다 따로 남긴다.
 * 키: 총괄은 조직별 `po:<조직 id>`, 팀 채널은 `team:<팀 id>`. 새로 고침·휴대폰에서도 남도록 localStorage.
 */
export interface Att { id: string; url: string; name: string; /** 문서면 'file'(없으면 이미지) */ kind?: 'image' | 'file'; size?: number }
export interface Draft { text: string; atts: Att[] }
export interface DraftState extends Draft { key: string | undefined }
type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const DRAFT = (k: string) => `hl-draft:${k}`;
/** 총괄 입력창의 초안 키(조직별) */
export const poDraftKey = (orgId: string) => `po:${orgId}`;

const store = (): Storage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };

export function loadDraft(k: string | undefined, s: Storage | null = store()): Draft {
  if (!k || !s) return { text: '', atts: [] };
  try {
    let raw = s.getItem(DRAFT(k));
    // 예전엔 총괄 초안이 조직과 상관없이 하나(hl-draft:po)였다 → 처음 연 조직으로 옮긴다
    if (raw == null && k.startsWith('po:')) { raw = s.getItem(DRAFT('po')); if (raw != null) { s.removeItem(DRAFT('po')); s.setItem(DRAFT(k), raw); } }
    const d = JSON.parse(raw ?? 'null') as Partial<Draft> | null;
    return { text: d?.text ?? '', atts: d?.atts ?? [] };
  } catch { return { text: '', atts: [] }; }
}
export function saveDraft(k: string | undefined, d: Draft, s: Storage | null = store()): void {
  if (!k || !s) return;
  try { if (!d.text && !d.atts.length) s.removeItem(DRAFT(k)); else s.setItem(DRAFT(k), JSON.stringify({ text: d.text, atts: d.atts })); } catch { /* 저장 공간 없음 */ }
}
/** 입력창의 대상이 바뀜(조직 전환·다른 팀): 지금 글은 원래 키에 남기고, 새 키의 초안을 읽는다 */
export function switchDraft(prev: DraftState, next: string | undefined, s: Storage | null = store()): DraftState {
  if (prev.key === next) return prev;
  saveDraft(prev.key, prev, s);
  return { key: next, ...loadDraft(next, s) };
}
/** 늦게 끝난 첨부 올리기: 올리기 시작한 입력창의 초안에 붙인다(그새 다른 입력창으로 갔어도) */
export function addAttTo(k: string | undefined, att: Att, s: Storage | null = store()): void {
  const d = loadDraft(k, s);
  saveDraft(k, { ...d, atts: [...d.atts, att] }, s);
}
