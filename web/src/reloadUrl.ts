/**
 * 새로 불러오기 주소 — 지금 주소의 값(?app=desktop · ?pop=term&id=… 등)은 그대로 두고 캐시 피하기 값(b·r)만 바꾼다.
 * 예전에는 「/?b=…#hash」로 바꿔 떠 있는 OS 창이 서버 재시작(새 화면) 뒤 전체 화면으로 열리던 버그가 있었다.
 */
export function freshURL(search: string, hash: string, key: 'b' | 'r', val: string): string {
  const q = new URLSearchParams(search);
  q.delete('b'); q.delete('r');
  q.set(key, val);
  return `/?${q.toString()}${hash}`;
}
