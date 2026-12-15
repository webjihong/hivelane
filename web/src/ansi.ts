/**
 * 터미널 출력의 ANSI 색(SGR)을 화면 조각으로. 지원: 굵게·흐리게·밑줄, 기본 16색(30–37·90–97·40–47·100–107), 초기화.
 * 그 밖의 제어 코드(커서 이동 등)는 지운다. 줄 안의 \r(진행 표시 덮어쓰기)은 마지막 덮어쓴 내용만 남긴다.
 */
export interface AnsiSpan { text: string; fg?: number; bg?: number; bold?: boolean; dim?: boolean; underline?: boolean }

// eslint-disable-next-line no-control-regex -- 제어 문자 처리
const CSI = /\x1b\[([0-9;?]*)([A-Za-z])|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>]/g;

/** 색 코드 없애기(글만) */
export function stripAnsi(s: string): string { return collapseCR(s.replace(CSI, '')); }

/** 줄마다 \r 뒤의 마지막 내용만(진행 막대 덮어쓰기) */
function collapseCR(s: string): string {
  return s.split('\n').map((l) => { const parts = l.split('\r'); for (let i = parts.length - 1; i >= 0; i--) if (parts[i]) return parts[i]!; return ''; }).join('\n');
}

export function ansiSpans(input: string): AnsiSpan[] {
  const out: AnsiSpan[] = [];
  let cur: Omit<AnsiSpan, 'text'> = {};
  let last = 0;
  const s = collapseCR(input);
  const push = (text: string) => { if (!text) return; const prev = out[out.length - 1]; if (prev && same(prev, cur)) prev.text += text; else out.push({ text, ...cur }); };
  for (const m of s.matchAll(CSI)) {
    push(s.slice(last, m.index));
    last = m.index! + m[0].length;
    if (m[2] !== 'm') continue; // 색이 아닌 제어는 버림
    const codes = (m[1] || '0').split(';').map((x) => Number(x) || 0);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!;
      if (c === 0) cur = {};
      else if (c === 1) cur = { ...cur, bold: true };
      else if (c === 2) cur = { ...cur, dim: true };
      else if (c === 4) cur = { ...cur, underline: true };
      else if (c === 22) cur = { ...cur, bold: false, dim: false };
      else if (c === 24) cur = { ...cur, underline: false };
      else if (c >= 30 && c <= 37) cur = { ...cur, fg: c - 30 };
      else if (c >= 90 && c <= 97) cur = { ...cur, fg: c - 90 + 8 };
      else if (c === 39) cur = { ...cur, fg: undefined };
      else if (c >= 40 && c <= 47) cur = { ...cur, bg: c - 40 };
      else if (c >= 100 && c <= 107) cur = { ...cur, bg: c - 100 + 8 };
      else if (c === 49) cur = { ...cur, bg: undefined };
      else if ((c === 38 || c === 48) && codes[i + 1] === 5) i += 2; // 256색은 건너뜀(기본색으로)
      else if ((c === 38 || c === 48) && codes[i + 1] === 2) i += 4; // 트루컬러도
    }
  }
  push(s.slice(last));
  return out;
}
const same = (a: Omit<AnsiSpan, 'text'>, b: Omit<AnsiSpan, 'text'>) => a.fg === b.fg && a.bg === b.bg && !!a.bold === !!b.bold && !!a.dim === !!b.dim && !!a.underline === !!b.underline;

/** 실패 때 강조할 마지막 오류 줄(없으면 마지막 줄) */
export function lastErrorLine(text: string): string | null {
  const lines = stripAnsi(text).split('\n').map((l) => l.trim()).filter(Boolean);
  return [...lines].reverse().find((l) => /error|fail|exception|traceback|denied|not found|cannot|실패|오류|에러/i.test(l)) ?? lines[lines.length - 1] ?? null;
}
