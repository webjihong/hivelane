/** 복사 핵심(화면 의존 없음 · 테스트용으로 분리) — copy.ts 참고 */
export type CopyResult = 'ok' | 'empty' | 'fail';
interface Env { clipboard?: { writeText(s: string): Promise<void> } | null; doc?: Document | null }

export async function copyText(text: string | null | undefined, env: Env = { clipboard: globalThis.navigator?.clipboard ?? null, doc: globalThis.document ?? null }): Promise<CopyResult> {
  const v = text ?? '';
  if (!v.trim()) return 'empty';
  if (env.clipboard) {
    try { await env.clipboard.writeText(v); return 'ok'; } catch { /* 아래로 */ }
  }
  const doc = env.doc;
  if (!doc) return 'fail';
  try {
    const ta = doc.createElement('textarea');
    ta.value = v;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.top = '0'; ta.style.left = '0'; ta.style.opacity = '0';
    doc.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange?.(0, v.length);
    const ok = doc.execCommand('copy');
    ta.remove();
    return ok ? 'ok' : 'fail';
  } catch { return 'fail'; }
}
