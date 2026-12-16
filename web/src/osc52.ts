/**
 * OSC 52(터미널 안 프로그램이 클립보드에 넣기) 해석 — tmux 마우스 모드에서 끌어 고른 글은 tmux 가 이 신호로 보낸다.
 * 형식: 「<대상>;<base64>」(대상 c·p·s… 또는 비어 있음). 「?」(읽기 요청)·빈 값·깨진 값은 null.
 */
export function decodeOsc52(data: string): string | null {
  const i = data.indexOf(';');
  const b64 = (i >= 0 ? data.slice(i + 1) : data).trim();
  if (!b64 || b64 === '?') return null;
  try {
    const bin = atob(b64);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    return text.trim() ? text : null;
  } catch { return null; }
}
