/**
 * 맥을 쓰는 중인가 — 서버가 맥의 유휴 시간(마지막 키보드·마우스 입력 뒤 지난 시간)과 화면 잠금만 직접 읽는다.
 * 맥 앱이 꺼져 있거나 브라우저로만 볼 때도 맞고, 권한이 필요 없다. 무엇을 입력했는지는 읽지 않는다.
 * AI 의 브라우저 조작(CDP)은 맥 입력이 아니라서 유휴 시간을 되돌리지 않는다(2026-12-24 실측: 25초 동안 타자·클릭에도 계속 늘어남).
 */
import { execFile } from 'node:child_process';

export interface MacState { idleMs: number; locked: boolean }
export type ReadMac = () => Promise<MacState | null>;

const ioreg = (args: string[]): Promise<string> => new Promise((ok) => { execFile('/usr/sbin/ioreg', args, { timeout: 1500, maxBuffer: 4 * 1024 * 1024 }, (e, out) => ok(e ? '' : String(out))); });

/** 읽지 못하면 null(그러면 휴대폰으로 바로 보낸다) */
export const readMac: ReadMac = async () => {
  if (process.platform !== 'darwin') return null;
  const [hid, root] = await Promise.all([ioreg(['-r', '-k', 'HIDIdleTime', '-d', '1', '-c', 'IOHIDSystem']), ioreg(['-n', 'Root', '-d1'])]);
  return parseMac(hid, root);
};
export function parseMac(hid: string, root: string): MacState | null {
  const idle = /"HIDIdleTime" = (\d+)/.exec(hid)?.[1];
  const lock = /"IOConsoleLocked" = (Yes|No)/.exec(root)?.[1];
  return idle && lock ? { idleMs: Number(idle) / 1e6, locked: lock === 'Yes' } : null;
}
