/**
 * 셸 글 해석기(공용) — 돈 판정(teams/moneyAct.ts)과 폴더 밖 쓰기 판정(agents/shellWrite.ts)이 함께 쓴다.
 * 따옴표·역슬래시·변수·치환·heredoc·리디렉션·파이프·( )·[[ ]]·(( )) 를 읽어 단순 명령 목록으로 바꾼다. 읽지 못하면 null.
 *
 * ctx.strict 를 주면 「경로를 정하는 데 필요한 것」까지 남긴다: 명령마다 그때의 폴더(cd 반영), 값을 모르는 자리(UNK),
 * for 문 변수의 여러 값. strict 가 없으면 글자 그대로 둔다(돈 판정은 $STRIPE_KEY 같은 이름도 본다).
 */
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, normalize, resolve } from 'node:path';

export interface Cmd {
  words: string[];
  /** 표준 입력으로 들어가는 글(heredoc · <<<) */
  stdin: string | null;
  /** 출력이 가는 파일(마지막 것) */
  out: string | null;
  /** 출력이 가는 파일 모두 */
  outs: string[];
  /** 파이프로 앞에 붙은 명령 */
  from: Cmd | null;
  /** strict: 이 명령이 도는 폴더(모르면 null) */
  cwd: string | null;
  /** 치환 $( ) 안에서 온 명령 */
  sub?: boolean;
}
export interface Strict { cwd: string | null; prev: string | null; stack: (string | null)[]; /** 여러 값 묶음(번호로 찾음) */ loops: string[][]; /** source 로 읽는 파일의 글(변수 값을 알려고) */ load?: (path: string) => string | null }
export interface Ctx { vars: Map<string, string>; files: Map<string, string>; depth: number; strict?: Strict }

/** 값을 알 수 없는 자리 */
export const UNK = '\u0003';
/** 여러 값 가운데 하나인 자리 */
export const oneOf = (st: Strict, vals: string[]): string => { st.loops.push(vals); return `\u0001${st.loops.length - 1}\u0002`; };
/** 여러 값 표시를 풀어 가능한 글 모두로. 너무 많으면 null */
export function alternatives(w: string, st: Strict, d = 0): string[] | null {
  const m = w.match(/\u0001(\d+)\u0002/);
  if (!m) return [w];
  if (d > 6) return null;
  const out: string[] = [];
  for (const v of st.loops[Number(m[1])] ?? []) {
    const r = alternatives(w.slice(0, m.index) + v + w.slice(m.index! + m[0].length), st, d + 1);
    if (!r || out.length + r.length > 500) return null;
    out.push(...r);
  }
  return out;
}
/** 낱말 → 절대 경로(심볼릭 링크는 안 풂). 정할 수 없으면 null */
export function toPath(w: string, cwd: string | null): string | null {
  if (w.includes(UNK)) return null;
  if (/^~\+(?=$|\/)/.test(w)) return cwd === null ? null : normalize(cwd + w.slice(2));
  const h = w.replace(/^~(?=$|\/)/, homedir());
  if (/^~[A-Za-z_-]/.test(h)) return normalize(`/${h}`); // ~다른사용자 — 어디든 폴더 밖
  if (isAbsolute(h)) return normalize(h);
  return cwd === null ? null : resolve(cwd, h);
}

const KEYWORD = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time', 'coproc']);
const DECL = /^(export|declare|local|readonly|typeset)$/;

/** heredoc 표시(<<EOF)를 읽는다. at 은 << 다음 */
function hereTag(s: string, at: number): { tag: string; dash: boolean } | null {
  const m = s.slice(at, at + 200).match(/^(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;|&<>()'"]+))/);
  return m ? { dash: !!m[1], tag: m[2] ?? m[3] ?? m[4] ?? '' } : null;
}
const isEnd = (line: string, tag: string, dash: boolean): boolean => (dash ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === tag;

/** 닫는 괄호까지(따옴표·중첩·주석·heredoc 고려). from 은 여는 괄호 다음 */
function closeParen(s: string, from: number): number {
  let d = 1;
  const heres: { tag: string; dash: boolean }[] = [];
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\') { i++; continue; }
    if (c === "'") { i = s.indexOf("'", i + 1); if (i < 0) return -1; continue; }
    if (c === '"') { i = closeQuote(s, i + 1); if (i < 0) return -1; continue; }
    if (c === '#' && /[\s;(]/.test(s[i - 1] ?? ' ')) { while (i < s.length && s[i] !== '\n') i++; i--; continue; }
    if (c === '<' && s[i + 1] === '<') {
      if (s[i + 2] === '<') { i += 2; continue; }
      const h = hereTag(s, i + 2);
      if (h && !/^\d/.test(h.tag)) heres.push(h); // 1<<3 같은 셈은 아님
      i++; continue;
    }
    if (c === '\n' && heres.length) {
      for (const h of heres.splice(0)) {
        for (;;) {
          const e = s.indexOf('\n', i + 1);
          if (e < 0) return -1;
          const line = s.slice(i + 1, e);
          i = e;
          if (isEnd(line, h.tag, h.dash)) break;
        }
      }
      continue;
    }
    if (c === '(') d++;
    else if (c === ')' && --d === 0) return i;
  }
  return -1;
}
/** 닫는 큰따옴표까지. 안의 $( ) · ` ` 는 건너뛴다 */
function closeQuote(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\') i++;
    else if (c === '"') return i;
    else if (c === '$' && s[i + 1] === '(') { i = closeParen(s, i + 2); if (i < 0) return -1; } else if (c === '`') { i = closeTick(s, i + 1); if (i < 0) return -1; }
  }
  return -1;
}
function closeTick(s: string, from: number): number {
  for (let i = from; i < s.length; i++) { if (s[i] === '\\') i++; else if (s[i] === '`') return i; }
  return -1;
}
const untick = (s: string): string => s.replace(/\\([\\`$])/g, '$1');

/** 셸 글을 단순 명령들로. 치환 안의 명령도 함께. 해석하지 못하면 null */
export function parse(s: string, ctx: Ctx): Cmd[] | null {
  const st = ctx.strict;
  const out: Cmd[] = [];
  const fresh = (from: Cmd | null = null): Cmd => ({ words: [], stdin: null, out: null, outs: [], from, cwd: st?.cwd ?? null });
  let cur = fresh();
  let w = ''; let has = false; let bad = false; let cond = false;
  let redir: '' | 'out' | 'in' | 'here' | 'str' = ''; let dash = false;
  const heres: { cmd: Cmd; tag: string; raw: boolean; dash: boolean }[] = [];
  const shells: Pick<Strict, 'cwd' | 'prev' | 'stack'>[] = []; // ( ) 안에서 바꾼 폴더는 밖으로 나오지 않는다
  let quoted = false; // 지금 낱말에 따옴표가 있었나(<<'EOF' 는 본문을 그대로)

  const endWord = () => {
    if (!has) return;
    const v = w; const raw = quoted; w = ''; has = false; quoted = false;
    if (redir) {
      if (redir === 'out') { cur.out = v; cur.outs.push(v); } else if (redir === 'str') cur.stdin = v; else if (redir === 'here') heres.push({ cmd: cur, tag: v, raw, dash });
      redir = ''; return;
    }
    if (!cur.words.length) {
      if (KEYWORD.has(v)) return;
      const a = v.match(/^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/);
      if (a) { ctx.vars.set(a[1]!, (a[2] ? ctx.vars.get(a[1]!) ?? '' : '') + a[3]!); return; }
      if (v === '[[' && !raw) cond = true;
    }
    if (cond && v === ']]' && !raw) cond = false;
    cur.words.push(v);
  };
  /** strict: cd · pushd · popd 를 따라간다 */
  const move = (c: Cmd) => {
    if (!st) return;
    const ws = /^(builtin|command)$/.test(c.words[0] ?? '') ? c.words.slice(1) : c.words;
    if (!/^(cd|chdir|pushd|popd)$/.test(ws[0] ?? '')) return;
    const to = ws.slice(1).find((x) => x === '-' || !/^-/.test(x));
    const was = st.cwd;
    if (ws[0] === 'popd') st.cwd = st.stack.length ? st.stack.pop()! : null;
    else {
      if (ws[0] === 'pushd') st.stack.push(was);
      if (to === '-') st.cwd = st.prev;
      else { // 여러 값이어도 같은 폴더의 형제면(lamb-$p) 하나로 대표한다
        const ps = [...new Set((alternatives(to ?? '~', st) ?? [UNK]).map((x) => toPath(x, was)))];
        st.cwd = ps.length === 1 || (ps[0] && ps.every((x) => x && dirname(x) === dirname(ps[0]!))) ? ps[0]! : null;
      }
    }
    st.prev = was;
  };
  const endCmd = (pipe = false) => {
    endWord(); redir = '';
    const c = cur;
    if (c.words.length || c.outs.length) {
      // 변수 기록: export A=b · for v in a b c
      if (DECL.test(c.words[0] ?? '')) for (const x of c.words.slice(1)) { const a = x.match(/^([A-Za-z_]\w*)=([\s\S]*)$/); if (a) ctx.vars.set(a[1]!, a[2]!); }
      if ((c.words[0] === 'for' || c.words[0] === 'select') && c.words[2] === 'in') { const vs = c.words.slice(3); ctx.vars.set(c.words[1]!, st && vs.length > 1 ? oneOf(st, vs) : vs.join(' ')); }
      if (st && c.words[0] === 'read') for (const x of c.words.slice(1)) if (/^[A-Za-z_]\w*$/.test(x)) ctx.vars.set(x, UNK);
      c.cwd = st?.cwd ?? null;
      out.push(c);
      move(c);
      if (st) {
        if ((c.words[0] === 'source' || c.words[0] === '.') && c.words[1] && ctx.depth < 4) { const p = toPath(c.words[1], c.cwd); const t = p ? st.load?.(p) : null; if (t) parse(t, { ...ctx, depth: ctx.depth + 1 }); }
        if (c.words.length) ctx.vars.set('_', c.words[c.words.length - 1]!);
      }
    }
    cur = fresh(pipe && c.words.length ? c : null);
  };
  /** strict: 치환의 결과를 아는 것만 값으로 */
  const known = (r: Cmd[]): string => {
    let x = r.filter((y) => !y.sub);
    const list = listing(x, st!); if (list !== null) return list;
    const c = x[x.length - 1];
    if (!c) return '';
    x = x.filter((y) => y.words[0] !== 'cd');
    const b = base(c.words[0] ?? ''); const args = c.words.slice(1); const last = args[args.length - 1] ?? '';
    if (b === 'mktemp') return args.find((a) => a.includes('/') || a.includes(UNK)) ?? '/tmp/mktemp';
    if (/^(date|basename|wc|uuidgen)$/.test(b)) return '0';
    if (b === 'pwd') return c.cwd ?? UNK;
    if (x.length === 1 && !c.from) {
      const t = said(c); if (t !== null) return t;
      if (b === 'dirname' && last) return last.includes('\u0001') || last.startsWith(UNK) ? UNK : dirname(last);
      if (b === 'realpath' || b === 'readlink') return last || UNK;
      if (b === 'git' && args[0] === 'rev-parse' && args.includes('--show-toplevel')) return c.cwd ?? UNK;
    }
    return UNK;
  };
  /** 치환 안의 명령을 따로 판정 대상에 넣고, 글자만 내는 echo·printf 면 그 글로 바꾼다 */
  const sub = (inner: string): string => {
    // 치환 안은 하위 셸: cd 가 밖으로 나오지 않는다
    const c2: Ctx = { ...ctx, depth: ctx.depth + 1, ...(st ? { strict: { ...st, stack: [...st.stack] } } : {}) };
    const half = /(^|[\s;&|(])case\s[\s\S]*\sin\b/.test(inner) && !/\besac\b/.test(inner); // case 의 ) 에서 잘못 닫힘
    const r = ctx.depth > 6 || half ? null : parse(inner, c2);
    if (!r) { bad = true; return '$()'; }
    const v = st ? known(r) : r.length === 1 && !r[0]!.from ? said(r[0]!) ?? '$()' : '$()';
    for (const x of r) { x.sub = true; out.push(x); }
    return v;
  };
  /** 셈 $(( )) 안의 치환만 */
  const inMath = (t: string) => {
    for (let k = 0; k < t.length; k++) {
      if (t[k] === '$' && t[k + 1] === '(') { const e = closeParen(t, k + 2); if (e < 0) { bad = true; return; } dollarParen(t, k, e); k = e; } else if (t[k] === '`') { const e = closeTick(t, k + 1); if (e < 0) { bad = true; return; } sub(untick(t.slice(k + 1, e))); k = e; }
    }
  };
  /** t[i] = '$(' , e = 닫는 괄호 */
  const dollarParen = (t: string, i: number, e: number): string => {
    if (t[i + 2] === '(' && closeParen(t, i + 3) === e - 1) { inMath(t.slice(i + 3, e - 1)); return '0'; }
    return sub(t.slice(i + 2, e));
  };
  const put = (v: string, q: boolean) => {
    if (q) { w += v; has = true; return; }
    v.split(/\s+/).forEach((p, n) => { if (n) endWord(); if (p) { w += p; has = true; } }); // 따옴표가 없으면 낱말로 나뉜다
  };
  const each = (v: string, f: (x: string) => string): string => { const a = alternatives(v, st!); return !a ? UNK : a.length === 1 ? f(a[0]!) : oneOf(st!, a.map(f)); };
  /** s[i] = '$' → 마지막으로 읽은 자리 */
  const variable = (i: number, q: boolean): number => {
    const m = s.slice(i, i + 2000).match(/^\$(?:\{([A-Za-z_]\w*)(?:\[[@*\d]+\])?(?::?[-=]([^{}$`]*))?\}|([A-Za-z_]\w*))/);
    if (m) {
      const n = m[1] ?? m[3]!;
      const v = ctx.vars.get(n) ?? (st ? shellVar(n, st) : undefined) ?? m[2];
      if (v === undefined) { w += st ? UNK : m[0]; has = true; } else put(v, q);
      return i + m[0].length - 1;
    }
    if (!st) { w += '$'; has = true; return i; }
    const n = s[i + 1] ?? '';
    if (n === '{') {
      let d = 0; let e = i + 1;
      for (; e < s.length; e++) { if (s[e] === '\\') e++; else if (s[e] === '{') d++; else if (s[e] === '}' && --d === 0) break; }
      if (e >= s.length) { bad = true; return s.length; }
      const body = s.slice(i + 2, e);
      inMath(body);
      const x = body.match(/^([A-Za-z_]\w*)(?:\[[@*\d]+\])?([\s\S]*)$/);
      const v = x ? ctx.vars.get(x[1]!) ?? shellVar(x[1]!, st) : undefined; const op = x?.[2] ?? '';
      if (body.startsWith('#') || op === '##*/') put('0', q); // 길이 · 파일 이름만
      else if (v === undefined) put(UNK, q);
      else if (/^%%?\/$/.test(op)) put(each(v, (y) => y.replace(/(.)\/$/, '$1')), q);
      else if (/^##?[^/]*$/.test(op) && !v.includes(UNK) && !alternatives(v, st)?.some((y) => y.includes('/'))) put('0', q); // 폴더가 없는 이름의 앞을 자른다
      else if (/^\/\/?[^/$`]+\/[^/$`]*$/.test(op) && !op.includes('..')) put(v, q); // 이름 바꾸기 — 폴더는 그대로
      else if (/^%%?\/\*$/.test(op)) put(each(v, (y) => y.replace(/\/[^/]*$/, '')), q);
      else if (/^%%?[^/]*$/.test(op)) put(v, q); // 끝만 자른다 — 폴더는 그대로
      else put(UNK, q);
      return e;
    }
    if (/[$!?#-]/.test(n)) { w += '0'; has = true; return i + 1; }
    if (/[\d@*]/.test(n)) { w += UNK; has = true; return i + 1; }
    w += '$'; has = true; return i;
  };

  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'") { const e = s.indexOf("'", i + 1); if (e < 0) return null; w += s.slice(i + 1, e); has = quoted = true; i = e; continue; }
    if (c === '$' && s[i + 1] === "'") {
      let e = i + 2; while (e < s.length && s[e] !== "'") e += s[e] === '\\' ? 2 : 1;
      if (e >= s.length) return null;
      w += s.slice(i + 2, e).replace(/\\x([0-9a-f]{1,2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/\\([0-7]{1,3})/g, (_, h: string) => String.fromCharCode(parseInt(h, 8))).replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
      has = quoted = true; i = e; continue;
    }
    if (c === '"') {
      i++;
      for (; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === '\\') { const n = s[++i] ?? ''; if (n !== '\n') w += /["\\$`]/.test(n) ? n : `\\${n}`; } else if (s[i] === '$' && s[i + 1] === '(') { const e = closeParen(s, i + 2); if (e < 0) return null; w += dollarParen(s, i, e); i = e; } else if (s[i] === '`') { const e = closeTick(s, i + 1); if (e < 0) return null; w += sub(untick(s.slice(i + 1, e))); i = e; } else if (s[i] === '$') i = variable(i, true);
        else w += s[i];
      }
      if (i >= s.length) return null;
      has = quoted = true;
      continue;
    }
    if (c === '\\') { // 줄 끝의 \ 는 다음 줄로 이어짐
      if (s[i + 1] === '\n') { i++; continue; }
      if (s[i + 1] === '\r' && s[i + 2] === '\n') { i += 2; continue; }
      w += s[++i] ?? ''; has = true; if (redir === 'here') quoted = true; continue;
    }
    if (c === '`') { const e = closeTick(s, i + 1); if (e < 0) return null; put(sub(untick(s.slice(i + 1, e))), false); i = e; continue; }
    if ((c === '$' || ((c === '<' || c === '>') && !cond)) && s[i + 1] === '(') {
      const e = closeParen(s, i + 2); if (e < 0) return null;
      if (c === '$') put(dollarParen(s, i, e), false);
      else { const v = sub(s.slice(i + 2, e)); put(st ? '/dev/fd/9' : v, false); }
      i = e; continue;
    }
    if (c === '$') { i = variable(i, false); continue; }
    if (c === '#' && !has) { while (i < s.length && s[i] !== '\n') i++; i--; continue; }
    if (cond) { if (/\s/.test(c)) endWord(); else { w += c; has = true; } continue; }
    if (c === '\n') {
      endCmd();
      while (heres.length) { // heredoc 본문
        const h = heres.shift()!;
        const lines = s.slice(i + 1).split('\n');
        const n = lines.findIndex((l) => isEnd(l, h.tag, h.dash));
        const text = lines.slice(0, n < 0 ? undefined : n).join('\n');
        h.cmd.stdin = text;
        // 따옴표 없는 <<EOF 는 본문의 $( ) · ` ` 를 실행한다
        if (!h.raw) {
          for (let k = 0; k < text.length; k++) {
            if (text[k] === '\\') { k++; continue; }
            if (text[k] === '$' && text[k + 1] === '(') { const e = closeParen(text, k + 2); if (e > 0) { dollarParen(text, k, e); k = e; } else if (st) bad = true; } else if (text[k] === '`') { const e = closeTick(text, k + 1); if (e > 0) { sub(untick(text.slice(k + 1, e))); k = e; } }
          }
        }
        i += n < 0 ? s.length : lines.slice(0, n + 1).join('\n').length + 1;
      }
      // heredoc 끝줄 뒤에서 이어 간다(다음 명령 시작)
      continue;
    }
    if (/\s/.test(c)) { endWord(); continue; }
    if (c === '&' && s[i + 1] === '>') { endWord(); redir = 'out'; i++; while (/[>|!]/.test(s[i + 1] ?? '')) i++; continue; }
    if (c === '|' || c === ';' || c === '&') {
      if (s[i + 1] === c || (c === '|' && s[i + 1] === '&')) { const pipe = c === '|' && s[i + 1] === '&'; i++; endCmd(pipe); } else endCmd(c === '|');
      continue;
    }
    if (c === '(') {
      // A=(a b c) 배열
      if (/^[A-Za-z_]\w*\+?=$/.test(w) && !quoted && (!cur.words.length || DECL.test(cur.words[0]!))) {
        const e = closeParen(s, i + 1); if (e < 0) return null;
        const r = parse(s.slice(i + 1, e), { ...ctx, depth: ctx.depth + 1 }); if (!r) return null;
        out.push(...r.filter((x) => x.sub));
        const vs = r.filter((x) => !x.sub).flatMap((x) => x.words);
        ctx.vars.set(w.replace(/\+?=$/, ''), st && vs.length > 1 ? oneOf(st, vs) : vs.join(' '));
        w = ''; has = false; i = e; continue;
      }
      // (( 셈 ))
      if (s[i + 1] === '(' && !has && (!cur.words.length || cur.words[0] === 'for')) {
        const e = closeParen(s, i + 1);
        if (e > 0 && closeParen(s, i + 2) === e - 1) { inMath(s.slice(i + 2, e - 1)); i = e; continue; }
      }
      endCmd(); if (st) shells.push({ cwd: st.cwd, prev: st.prev, stack: [...st.stack] });
      continue;
    }
    if (c === ')') { endCmd(); const was = shells.pop(); if (st && was) Object.assign(st, was); cur = fresh(); continue; }
    if (c === '>' || c === '<') {
      if (/^\d+$/.test(w) && !quoted) { w = ''; has = false; } else endWord();
      if (c === '<' && s.startsWith('<<<', i)) { redir = 'str'; i += 2; } else if (c === '<' && s[i + 1] === '<') { redir = 'here'; dash = s[i + 2] === '-'; i += dash ? 2 : 1; } else if (c === '<' && s[i + 1] === '>') { redir = 'out'; i++; } else {
        redir = c === '>' ? 'out' : 'in';
        while (c === '>' && /[>|!]/.test(s[i + 1] ?? '')) i++;
        if (s[i + 1] === '&') { i++; if (/[\d-]/.test(s[i + 1] ?? '')) { redir = ''; while (/[\d-]/.test(s[i + 1] ?? '')) i++; } } // 2>&1 · >&파일
      }
      continue;
    }
    w += c; has = true;
  }
  endCmd();
  return bad || (st && cond) ? null : out;
}

/** 파일 목록을 내는 명령(ls · find · grep -l · git ls-files) → 그 목록이 놓이는 폴더. 뒤에 head·sort 같은 거르기만 붙은 것까지 */
function listing(x: Cmd[], st: Strict): string | null {
  const c = x[0];
  if (!c?.words.length || x.slice(1).some((y, i) => y.from !== x[i] || !/^(head|tail|sort|uniq|grep|egrep|tac)$/.test(base(y.words[0] ?? '')))) return null;
  const b = base(c.words[0]!); const args = c.words.slice(1);
  const at = (roots: string[]) => (roots.length > 1 ? oneOf(st, roots) : roots[0] ?? '.');
  if (b === 'git') return args.includes('ls-files') || (args[0] === 'grep' && args.some((a) => /^-[a-zA-Z]*l|^--files/.test(a))) || ((args[0] === 'diff' || args[0] === 'show') && args.includes('--name-only')) ? '.' : null;
  const pos = args.filter((a) => !a.startsWith('-'));
  if (b === 'ls') return at(pos);
  if (b === 'find') { const n = args.findIndex((a) => /^[-(!]/.test(a)); return args.some((a) => /^-(exec|printf|ok)/.test(a)) ? null : at(n < 0 ? args : args.slice(0, n)); }
  if (/^(grep|egrep|fgrep|rg)$/.test(b) && args.some((a) => /^-[a-zA-Z]*l|^--files/.test(a))) return at(args.some((a) => /^-e/.test(a)) ? pos : pos.slice(1));
  return null;
}

/** 셸이 늘 갖고 있는 변수만(다른 환경 값은 읽지 않는다 — 거부 문구에 비밀값이 섞이지 않게) */
function shellVar(n: string, st: Strict): string | undefined {
  if (n === 'HOME') return homedir();
  if (n === 'PWD') return st.cwd ?? UNK;
  if (n === 'OLDPWD') return st.prev ?? UNK;
  if (n === 'TMPDIR') return tmpdir();
  if (n === 'USER' || n === 'LOGNAME') return userInfo().username;
  if (/^(RANDOM|SECONDS|LINENO|EPOCHSECONDS|BASHPID|UID|PPID)$/.test(n)) return '0';
  return undefined;
}

export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
export const base = (w: string): string => w.replace(/^.*\//, '').toLowerCase();
/** echo·printf·cat <<X 가 내보내는 글(모르면 null) */
export function said(c: Cmd): string | null {
  const b = base(c.words[0] ?? '');
  if (b === 'echo') return c.words.slice(1).filter((x, i) => i > 0 || !/^-[neE]+$/.test(x)).join(' ');
  if (b === 'printf') { const [f = '', ...r] = c.words.slice(1); let i = 0; return f.replace(/%s/g, () => r[i++] ?? '').replace(/\\n/g, '\n'); }
  if ((b === 'cat' || b === 'tee') && c.stdin !== null) return c.stdin;
  return null;
}
