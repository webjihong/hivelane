/**
 * 「이 명령이 작업 폴더 밖에 쓰는가」 — 셸을 해석해 **실제 쓰기 대상**만 본다.
 *   리디렉션(> >> >| &> >& <> 2>)의 대상 · 쓰기 명령(tee cp mv install ln dd sed -i truncate rsync …)의 대상 인자.
 *   셸이 실행하는 본문(bash -c · sh <<EOF · eval · 치환 · xargs · find -exec · 같은 명령에서 만든 스크립트)은 안까지 본다.
 * heredoc 본문, 따옴표 안 글, JS·정규식, 검색 패턴은 쓰기 대상이 아니다.
 * 해석하지 못한 명령은 예전 글자 규칙(legacy)으로 판정해 막는 쪽에 둔다.
 * 한계: node·python 같은 프로그램이 스스로 여는 파일, npm run·make 로 부른 스크립트 안의 쓰기는 볼 수 없다.
 */
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { alternatives, base, oneOf, parse, said, SHELLS, toPath, UNK, type Cmd, type Ctx } from './shell.ts';

export interface WriteHit { /** 무엇으로 쓰는가(> · tee · cp …) */ via: string; /** 쓰기 대상으로 본 경로(모르면 명령에 적힌 글) */ path: string; why: 'outside' | 'unknown' | 'unparsed' }
type Allowed = (p: string) => boolean;

/** 값이 다음 낱말로 오는 옵션(대상 인자와 헷갈리지 않게) */
const NONE = /^$/;
const VALUE: Record<string, RegExp> = {
  cp: /^(-S|--suffix)$/, mv: /^(-S|--suffix)$/, ln: /^(-S|--suffix)$/, install: /^(-[mogfSB]|--(mode|owner|group|suffix))$/,
  rsync: /^(-[efBTM]|--(rsh|exclude|include|filter|exclude-from|include-from|files-from|backup-dir|suffix|temp-dir|compare-dest|copy-dest|link-dest|partial-dir|log-file|bwlimit|timeout|port|chmod|chown|max-size|min-size|out-format|password-file|rsync-path|info|debug))$/,
  scp: /^-[PioFlcSJDX]$/, truncate: /^(-[sr]|--(size|reference))$/, touch: /^(-[tdrA]|--(date|reference))$/, mkdir: /^(-m|--mode)$/, ditto: /^(--arch|--bom)$/,
};
/** 앞에 붙어 뒤의 명령을 실행하는 것 → 값이 따로 오는 옵션 */
const WRAP: Record<string, RegExp> = {
  env: /^(-[uCP]|--(unset|chdir))$/, sudo: /^-[ugpCTRDh]$/, doas: /^-[uC]$/, command: NONE, builtin: NONE, exec: /^-a$/, nohup: NONE, time: /^-[fo]$/, timeout: /^(-[ks]|--(signal|kill-after))$/, gtimeout: /^(-[ks]|--(signal|kill-after))$/,
  nice: /^(-n|--adjustment)$/, caffeinate: /^-[tw]$/, stdbuf: /^-[ioe]$/, setsid: NONE, arch: NONE, xargs: /^(-[nIPLsEdJRSa]|--(max-args|max-procs|replace|delimiter|max-lines|arg-file))$/, noglob: NONE, nocorrect: NONE,
};

/** 뒤의 셸 명령이 이 맥이 아닌 곳(컨테이너·기기·원격)에서 돌거나, 뒤가 그냥 글인 것 */
const ELSEWHERE = new Set(['docker', 'podman', 'docker-compose', 'nerdctl', 'kubectl', 'adb', 'orb', 'limactl', 'multipass', 'vagrant', 'fly', 'flyctl', 'heroku', 'aws', 'gcloud', 'az', 'echo', 'printf', 'grep', 'rg', 'git', 'gh', 'which', 'man']);

/** 옵션을 뺀 인자 */
function plain(args: string[], value: RegExp): string[] {
  const out: string[] = []; let end = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!end && a === '--') { end = true; continue; }
    if (!end && a.startsWith('-') && a !== '-') { if (value.test(a)) i++; continue; }
    out.push(a);
  }
  return out;
}

/** 중괄호 펼치기 {a,b} */
function braces(w: string, d = 0): string[] {
  const m = d < 5 ? w.match(/^([\s\S]*?)\{([^{}]*,[^{}]*)\}([\s\S]*)$/) : null;
  return m ? m[2]!.split(',').flatMap((x) => braces(m[1]! + x + m[3]!, d + 1)) : [w];
}

class Judge {
  /** 같은 명령에서 만든 심볼릭 링크(아직 디스크에 없음): 링크 → 가리키는 곳 */
  private links: [string, string][] = [];
  constructor(private ok: Allowed) {}

  run(src: string, ctx: Ctx): WriteHit | null {
    if (!src.trim()) return null;
    const cwd = ctx.strict!.cwd;
    const cmds = ctx.depth > 8 ? null : parse(src, ctx);
    if (!cmds) return this.legacy(src, cwd);
    for (const c of cmds) {
      for (const o of c.outs) { const h = this.at(o, c, ctx, '>'); if (h) return h; }
      const h = this.cmd(c.words, c, ctx, 0);
      if (h) return h;
      this.keep(c, ctx);
    }
    return null;
  }

  /** 예전 글자 규칙 — 해석하지 못한 명령에만 */
  private legacy(src: string, cwd: string | null): WriteHit | null {
    for (const m of src.matchAll(/(?:>>?|\btee\s+(?:-a\s+)?)\s*(["']?)((?:~|\/|\$\{?HOME\b|(?:\.\/)?\.\.\/)[^\s"';|&]*)\1/g)) {
      const p = toPath(m[2]!.replace(/^\$\{?HOME\}?/, '~'), cwd);
      if (!p || !this.ok(p)) return { via: '>', path: p ?? m[2]!, why: 'unparsed' };
    }
    return null;
  }

  /** 낱말 하나가 쓰기 대상일 때 */
  private at(word: string, c: Cmd, ctx: Ctx, via: string): WriteHit | null {
    const all = alternatives(word, ctx.strict!);
    if (!all) return { via, path: show(word), why: 'unknown' };
    for (const w of all.flatMap((x) => braces(x))) {
      if (!w) continue;
      let known = w;
      const u = w.indexOf(UNK);
      if (u >= 0) { // out/$f 처럼 앞의 폴더를 알면 그 폴더로 판정
        known = w.slice(0, u);
        if (!known) return { via, path: show(w), why: 'unknown' };
        known = known.includes('/') ? known.slice(0, known.lastIndexOf('/') + 1) : '.';
      }
      const p = toPath(known, c.cwd);
      if (p === null) return { via, path: show(w), why: 'unknown' };
      const q = this.follow(p);
      if (!this.ok(q)) return { via, path: u >= 0 ? join(q, '…') : q, why: 'outside' };
    }
    return null;
  }
  private follow(p: string): string {
    let cur = p;
    for (let n = 0; n < 5; n++) { const l = this.links.find(([k]) => cur === k || cur.startsWith(`${k}/`)); if (!l) break; cur = l[1] + cur.slice(l[0].length); }
    return cur;
  }

  /** 같은 명령에서 만든 파일의 내용을 기억한다(뒤에서 bash 로 돌리면 그 내용으로 판정) */
  private keep(c: Cmd, ctx: Ctx): void {
    const tee = base(c.words[0] ?? '') === 'tee' ? c.words.slice(1).find((x) => !x.startsWith('-')) : undefined;
    const to = c.out ?? tee; if (!to) return;
    const body = (tee && c.stdin === null && c.from ? said(c.from) : null) ?? said(c);
    const p = toPath(to, c.cwd);
    if (p && body !== null) ctx.files.set(p, `${ctx.files.get(p) ?? ''}\n${body}`);
  }

  private cmd(words: string[], c: Cmd, ctx: Ctx, d: number): WriteHit | null {
    if (!words.length || d > 8) return null;
    const st = ctx.strict!;
    const b = base(words[0]!); const args = words.slice(1);
    const stdin = c.stdin ?? (c.from ? said(c.from) : null);
    const again = (ws: string[]) => this.cmd(ws, c, ctx, d + 1);
    /** 셸이 실행하는 글 */
    const shell = (s: string): WriteHit | null => {
      const all = alternatives(s, st);
      if (!all) return { via: b, path: show(s), why: 'unknown' };
      for (const x of all) { const h = this.run(x.replaceAll(UNK, '${_unknown_}'), { ...ctx, depth: ctx.depth + 1, strict: { ...st, cwd: c.cwd, stack: [...st.stack] } }); if (h) return h; }
      return null;
    };
    const file = (f: string) => { const p = toPath(f, c.cwd); const body = p ? ctx.files.get(p) : undefined; return body === undefined ? null : shell(body); };
    const each = (ts: string[]): WriteHit | null => { for (const t of ts) { const h = this.at(t, c, ctx, b); if (h) return h; } return null; };

    if (SHELLS.has(b)) {
      const i = args.findIndex((a) => /^-[A-Za-z]*c$/.test(a));
      if (i >= 0) return shell(args.slice(i + 1).find((a) => !/^[-+]/.test(a)) ?? '');
      const f = plain(args, /^[-+][oO]$/)[0];
      if (f && !args.includes('-s')) return file(f);
      return stdin ? shell(stdin) : null;
    }
    if (b === 'eval') return shell(args.join(' '));
    if (b === 'source' || b === '.') return args[0] ? file(args[0]) : null;
    if (b === 'ssh') { // 다른 컴퓨터에서 도는 명령은 이 맥의 폴더와 무관하다(이 맥으로 되돌아오는 것만 본다)
      const p = plain(args, /^-[bcDEeFIiJLlmOopQRSWw]$/);
      return /(^|@)(localhost|127\.0\.0\.1|::1)$/.test(p[0] ?? '') ? shell(p.slice(1).join(' ') || (stdin ?? '')) : null;
    }
    if (b === 'find' || b === 'fd' || b === 'gfind') {
      const roots: string[] = []; for (const a of args) { if (/^[-(!]/.test(a)) break; roots.push(a); }
      for (let i = 0; i < args.length; i++) {
        if (/^-(fprint|fprintf|fls|fprint0)$/.test(args[i]!)) { const h = this.at(args[i + 1] ?? '', c, ctx, 'find'); if (h) return h; }
        if (!/^(-exec|-execdir|-ok|-okdir|-x|-X)$/.test(args[i]!)) continue;
        const e = args.findIndex((a, n) => n > i && (a === ';' || a === '+'));
        const run = args.slice(i + 1, e < 0 ? undefined : e);
        for (const r of roots.length && run.some((a) => a.includes('{}')) ? roots : ['.']) { const h = again(run.map((a) => a.replaceAll('{}', r))); if (h) return h; }
      }
      return null;
    }
    const wrap = Object.hasOwn(WRAP, b) ? WRAP[b] : undefined;
    if (wrap) {
      let i = 0; let split: string | null = null; let hole = '';
      for (; i < args.length; i++) {
        const a = args[i]!;
        if (a === '--') { i++; break; }
        if (b === 'env' && /^(-S|--split-string)/.test(a)) { split = a.replace(/^(-S|--split-string=?)/, '') || args[++i] || ''; continue; }
        if (b === 'env' && /^[A-Za-z_]\w*=/.test(a)) continue;
        if (!a.startsWith('-')) break;
        if (b === 'xargs' && /^-[IJ]/.test(a)) hole = a.slice(2) || args[i + 1] || '';
        if (wrap.test(a)) i++;
      }
      if (split !== null) return shell([split, ...args.slice(i)].join(' '));
      if (/^g?timeout$/.test(b)) i++;
      let run = args.slice(i);
      if (b === 'xargs' && run.length) {
        const more = stdin?.split(/\s+/).filter(Boolean) ?? null;
        if (hole) { const v = more ? (more.length === 1 ? more[0]! : oneOf(st, more)) : UNK; run = run.map((a) => a.replaceAll(hole, v)); } else if (more) run = [...run, ...more];
        // 대상이 입력으로 오는 cp·mv 는 -t 가 없으면 마지막 인자를 알 수 없다
        else if (/^(cp|mv|ln|install|rsync)$/.test(base(run[0]!)) && !run.some((a) => /^(-t|--target-directory)/.test(a))) run = [...run, UNK, UNK];
      }
      return again(run);
    }

    const into = args.findIndex((a) => /^(-t|--target-directory)$/.test(a));
    const t = into >= 0 ? args[into + 1] : args.map((a) => a.match(/^(?:-t|--target-directory=)(.+)$/)?.[1]).find(Boolean);
    const n = b.replace(/^g(?=(tee|truncate|cp|mv|ln|install|sed|sort|awk)$)/, '');
    switch (n) {
      case 'tee': case 'sponge': case 'truncate': case 'touch': case 'mkdir':
        return each(plain(args, VALUE[n] ?? NONE));
      case 'cp': case 'mv': case 'install': case 'ditto': case 'rsync': case 'scp': case 'ln': {
        const p = plain(args, VALUE[n] ?? NONE);
        if (n === 'install' && args.some((a) => /^-[a-zA-Z]*d$|^--directory$/.test(a))) return each(p);
        if (t && /^(cp|mv|ln|install)$/.test(n)) return each([t]);
        const dst = p.length > 1 ? p[p.length - 1]! : n === 'ln' && p[0] ? basename(p[0]) : null;
        if (dst === null) return null;
        if ((n === 'rsync' || n === 'scp') && /^(\w[\w+.-]*:\/\/|[^/]*[^/\\]:)/.test(dst)) return null; // 다른 컴퓨터로 보냄
        const h = each([dst]); if (h) return h;
        if ((n === 'ln' || n === 'cp') && args.some((a) => /^-[a-zA-Z]*s|^--symbolic/.test(a))) this.link(p[0]!, dst, c.cwd);
        return null;
      }
      case 'dd': return each(args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)));
      case 'sed': {
        if (!args.some((a) => /^-[A-Za-z]*i|^--in-place/.test(a) && !/^-[ef]/.test(a))) return null;
        const own = args.some((a) => /^(-[A-Za-z]*[ef]|--(expression|file)(=.*)?)$/.test(a) && !/^-i/.test(a)) || args.some((a) => /^-e./.test(a));
        const p = plain(args, /^(-(?!i)[A-Za-z]*[efl]|--(expression|file))$/);
        // BSD 의 -i '' · -i .bak
        const k = args.findIndex((a) => /^-[A-Za-z]*i$/.test(a));
        if (k >= 0 && (args[k + 1] === '' || /^\.[\w-]+$/.test(args[k + 1] ?? '')) && p[0] === args[k + 1]) p.shift();
        return each(own ? p : p.slice(1));
      }
      case 'perl': case 'ruby': {
        if (!args.some((a) => /^-[A-Za-z0-9]*i/.test(a) && !/^-[eEIMm]/.test(a))) return null;
        const p = plain(args, /^-[A-Za-z0-9]*[eEIMm]$/);
        return each(args.some((a) => /^-[A-Za-z0-9]*[eE]$/.test(a)) ? p : p.slice(1));
      }
      case 'awk': case 'gawk': case 'mawk': case 'nawk': { // awk 의 print > "파일" · | "명령"
        const code = plain(args, /^-[Ffv]$/)[0] ?? '';
        for (const m of code.matchAll(/\bprintf?\b[^;}\n]*?>>?\s*"([^"]+)"/g)) { const h = this.at(m[1]!, c, ctx, 'awk >'); if (h) return h; }
        for (const m of code.matchAll(/\bprintf?\b[^;}\n]*?\|\s*"([^"]+)"|\bsystem\(\s*"([^"]+)"/g)) { const h = shell(m[1] ?? m[2]!); if (h) return h; }
        return null;
      }
      case 'curl': case 'wget': case 'sort': {
        const [short, long] = n === 'curl' ? ['o', 'output(?:-dir)?'] : n === 'wget' ? ['OP', 'output-document|directory-prefix'] : ['o', 'output'];
        const next = new RegExp(`^(?:-[a-zA-Z]*[${short}]|--(?:${long}))$`); const inline = new RegExp(`^(?:-[${short}]|--(?:${long})=)(.+)$`);
        const ts: string[] = [];
        args.forEach((a, i) => { if (next.test(a)) ts.push(args[i + 1] ?? ''); else { const m = a.match(inline); if (m) ts.push(m[1]!); } });
        return each(ts.filter((x) => x !== '-'));
      }
      default: {
        // 모르는 앞붙이(su · flock · scripts/lock.sh …) 뒤의 bash -c "…"
        const i = ELSEWHERE.has(b) ? -1 : args.findIndex((a, k) => SHELLS.has(base(a)) && /^-[A-Za-z]*c$/.test(args[k + 1] ?? ''));
        return i >= 0 ? again(args.slice(i)) : null;
      }
    }
  }
  private link(target: string, at: string, cwd: string | null): void {
    let l = toPath(at, cwd); if (!l) return;
    try { if (lstatSync(l).isDirectory()) l = join(l, basename(target)); } catch { /* 아직 없음 */ }
    const to = toPath(target, /^[/~]/.test(target) ? cwd : join(l, '..'));
    if (to && to !== l) this.links.push([l, to]);
  }
}

const show = (w: string): string => w.replaceAll(UNK, '$…').replace(/\u0001\d+\u0002/g, '$…');

/** 폴더 밖 쓰기(또는 어디인지 알 수 없는 쓰기)가 있으면 첫 번째 것 */
export function outsideWrite(command: string, cwd: string, allowed: Allowed): WriteHit | null {
  return new Judge(allowed).run(command, { vars: new Map(), files: new Map(), depth: 0, strict: { cwd, prev: null, stack: [], loops: [], load: script } });
}
/** source 하는 파일(변수 값을 알려고 읽는다) */
function script(p: string): string | null {
  try { return statSync(p).isFile() && statSync(p).size < 256_000 ? readFileSync(p, 'utf8') : null; } catch { return null; }
}
