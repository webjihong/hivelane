/** SSH 접속 대상 문자열 다루기 (호스트 추가 창) */
/** 「user@host:port」 ↔ 칸 셋 */
export function splitTarget(raw: string): { user: string; host: string; port: string } {
  const m = raw.trim().match(/^(?:([^@\s]+)@)?([^@\s]*?)(?::(\d{1,5}))?$/);
  return m ? { user: m[1] ?? '', host: m[2] ?? '', port: m[3] ?? '' } : { user: '', host: raw.trim(), port: '' };
}
export function joinTarget(user: string, host: string, port: string): string {
  const h = host.trim();
  if (!h) return '';
  const p = port.trim();
  return `${user.trim() ? `${user.trim()}@` : ''}${h}${p && p !== '22' ? `:${p}` : ''}`;
}
