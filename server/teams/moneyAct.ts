/**
 * 「돈이 나가는 행동인가」 판정 — 글자가 아니라 **무엇을 실행하는가**로 본다.
 *   명령: 셸을 해석해 실행 파일·하위 명령·URL·HTTP 메서드로(연결 ; && | · bash -c · 치환 $( ) · 변수 · env/sudo/xargs/ssh 앞붙이 · 인라인 코드까지)
 *   외부 연결 도구: 서비스·도구 이름(동사+대상)·입력의 실행 항목(module·url…)으로. 본문·제목에 돈 이야기가 있는 것은 보지 않는다
 *   브라우저: 실제 단추 글자로
 * 파일·폴더 이름, 검색어, 주석, 커밋 메시지, 시험·브랜치 이름은 근거가 아니다.
 * 한계: `node x.js`·`npm run x`·`make x` 처럼 내용을 알 수 없는 실행은 이름으로 판정하지 않는다(통과) — 실제로 돈이 드는지는
 *   실행하는 쪽이 안다. 그래서 팀·총괄이 스스로 알리는 인자(request_approval·terminal_run 의 money)를 둔다.
 */
export interface MoneyHit { /** 걸린 부분(카드에 보임 · 비밀값 없이) */ part: string; why: string }

const cut = (s: string, n = 80): string => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

/* ---------- 셸 해석 ---------- */
interface Cmd { words: string[]; /** 표준 입력으로 들어가는 글(heredoc · <<<) */ stdin: string | null; /** 출력이 가는 파일 */ out: string | null; /** 파이프로 앞에 붙은 명령 */ from: Cmd | null }
interface Ctx { vars: Map<string, string>; files: Map<string, string>; depth: number }

const KEYWORD = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time']);

/** 닫는 괄호까지(따옴표·중첩 고려). from 은 여는 괄호 다음 */
function closeParen(s: string, from: number): number {
  let d = 1; let q = '';
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\' && q !== "'") { i++; continue; }
    if (q) { if (c === q) q = ''; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === '(') d++;
    else if (c === ')' && --d === 0) return i;
  }
  return -1;
}

/** 셸 글을 단순 명령들로. 치환 안의 명령도 함께. 해석하지 못하면 null */
function parse(src: string, ctx: Ctx): Cmd[] | null {
  const s = src.replace(/\\\r?\n/g, ' ');
  const out: Cmd[] = [];
  let cur: Cmd = { words: [], stdin: null, out: null, from: null };
  let w = ''; let has = false; let bad = false;
  let redir: '' | 'out' | 'in' | 'here' | 'str' = '';
  const heres: { cmd: Cmd; tag: string; raw: boolean }[] = [];
  let quoted = false; // 지금 낱말에 따옴표가 있었나(<<'EOF' 는 본문을 그대로)

  const endWord = () => {
    if (!has) return;
    const v = w; const raw = quoted; w = ''; has = false; quoted = false;
    if (redir) {
      if (redir === 'out') cur.out = v; else if (redir === 'str') cur.stdin = v; else if (redir === 'here') heres.push({ cmd: cur, tag: v, raw });
      redir = ''; return;
    }
    if (!cur.words.length) {
      if (KEYWORD.has(v)) return;
      const a = v.match(/^([A-Za-z_]\w*)\+?=([\s\S]*)$/);
      if (a) { ctx.vars.set(a[1]!, a[2]!); return; }
    }
    cur.words.push(v);
  };
  const endCmd = (pipe = false) => {
    endWord(); redir = '';
    const c = cur;
    if (c.words.length) {
      // 변수 기록: export A=b · for v in a b c
      if (/^(export|declare|local|readonly|typeset)$/.test(c.words[0]!)) for (const x of c.words.slice(1)) { const a = x.match(/^([A-Za-z_]\w*)=([\s\S]*)$/); if (a) ctx.vars.set(a[1]!, a[2]!); }
      if (c.words[0] === 'for' && c.words[2] === 'in') ctx.vars.set(c.words[1]!, c.words.slice(3).join(' '));
      out.push(c);
    }
    cur = { words: [], stdin: null, out: null, from: pipe && c.words.length ? c : null };
  };
  /** 치환 안의 명령을 따로 판정 대상에 넣고, 글자만 내는 echo·printf 면 그 글로 바꾼다 */
  const sub = (inner: string): string => {
    const r = ctx.depth > 6 ? null : parse(inner, { ...ctx, depth: ctx.depth + 1 });
    if (!r) { bad = true; return '$()'; }
    out.push(...r);
    return r.length === 1 && !r[0]!.from ? said(r[0]!) ?? '$()' : '$()';
  };
  const variable = (i: number, quoted: boolean): number => {
    const m = s.slice(i).match(/^\$(?:\{([A-Za-z_]\w*)(?:\[[@*\d]+\])?(?::?[-=]([^{}]*))?\}|([A-Za-z_]\w*))/);
    if (!m) { w += '$'; has = true; return i; }
    const v = ctx.vars.get(m[1] ?? m[3]!) ?? m[2];
    if (v === undefined) { w += m[0]; has = true; } else if (quoted) { w += v; has = true; } else {
      const ps = v.split(/\s+/);
      ps.forEach((p, n) => { if (n) endWord(); if (p) { w += p; has = true; } });
    }
    return i + m[0].length - 1;
  };

  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "'") { const e = s.indexOf("'", i + 1); if (e < 0) return null; w += s.slice(i + 1, e); has = quoted = true; i = e; continue; }
    if (c === '$' && s[i + 1] === "'") {
      let e = i + 2; while (e < s.length && s[e] !== "'") e += s[e] === '\\' ? 2 : 1;
      if (e >= s.length) return null;
      w += s.slice(i + 2, e).replace(/\\x([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/\\n/g, '\n').replace(/\\(.)/g, '$1'); has = true; i = e; continue;
    }
    if (c === '"') {
      has = quoted = true; i++;
      for (; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === '\\') { const n = s[++i] ?? ''; w += /["\\$`]/.test(n) ? n : `\\${n}`; } else if (s[i] === '$' && s[i + 1] === '(') { const e = closeParen(s, i + 2); if (e < 0) return null; w += s[i + 2] === '(' ? '0' : sub(s.slice(i + 2, e)); i = e; } else if (s[i] === '`') { const e = s.indexOf('`', i + 1); if (e < 0) return null; w += sub(s.slice(i + 1, e)); i = e; } else if (s[i] === '$') i = variable(i, true);
        else w += s[i];
      }
      if (i >= s.length) return null;
      continue;
    }
    if (c === '\\') { w += s[++i] ?? ''; has = true; continue; }
    if (c === '`') { const e = s.indexOf('`', i + 1); if (e < 0) return null; w += sub(s.slice(i + 1, e)); has = true; i = e; continue; }
    if ((c === '$' || c === '<' || c === '>') && s[i + 1] === '(') {
      const e = closeParen(s, i + 2); if (e < 0) return null;
      const v = c === '$' && s[i + 2] === '(' ? '0' : sub(s.slice(i + 2, e));
      // 따옴표 없는 치환은 낱말로 나뉜다
      v.split(/\s+/).forEach((p, n) => { if (n) endWord(); if (p) { w += p; has = true; } });
      i = e; continue;
    }
    if (c === '$') { i = variable(i, false); continue; }
    if (c === '#' && !has) { while (i < s.length && s[i] !== '\n') i++; i--; continue; }
    if (c === '\n') {
      endCmd();
      while (heres.length) { // heredoc 본문
        const h = heres.shift()!;
        const lines = s.slice(i + 1).split('\n');
        const n = lines.findIndex((l) => l.trim() === h.tag);
        const text = lines.slice(0, n < 0 ? undefined : n).join('\n');
        h.cmd.stdin = text;
        // 따옴표 없는 <<EOF 는 본문의 $( ) · ` ` 를 실행한다
        if (!h.raw) for (let k = 0; k < text.length; k++) {
          if (text[k] === '\\') { k++; continue; }
          if (text[k] === '$' && text[k + 1] === '(' && text[k + 2] !== '(') { const e = closeParen(text, k + 2); if (e > 0) { sub(text.slice(k + 2, e)); k = e; } } else if (text[k] === '`') { const e = text.indexOf('`', k + 1); if (e > 0) { sub(text.slice(k + 1, e)); k = e; } }
        }
        i += n < 0 ? s.length : lines.slice(0, n + 1).join('\n').length + 1;
      }
      // heredoc 끝줄 뒤에서 이어 간다(다음 명령 시작)
      continue;
    }
    if (/\s/.test(c)) { endWord(); continue; }
    if (c === '&' && s[i + 1] === '>') { endWord(); redir = 'out'; i += s[i + 2] === '>' ? 2 : 1; continue; }
    if (c === '|' || c === ';' || c === '&') {
      if (s[i + 1] === c || (c === '|' && s[i + 1] === '&')) { const pipe = c === '|' && s[i + 1] === '&'; i++; endCmd(pipe); } else endCmd(c === '|');
      continue;
    }
    if (c === '(' || c === ')') { endCmd(); continue; }
    if (c === '>' || c === '<') {
      if (/^\d$/.test(w)) { w = ''; has = false; } else endWord();
      if (c === '<' && s.startsWith('<<<', i)) { redir = 'str'; i += 2; } else if (c === '<' && s[i + 1] === '<') { redir = 'here'; i += s[i + 2] === '-' ? 2 : 1; } else if (s[i + 1] === '&') { i++; while (/[\d-]/.test(s[i + 1] ?? '')) i++; } else { redir = c === '>' ? 'out' : 'in'; if (/[>|]/.test(s[i + 1] ?? '')) i++; }
      continue;
    }
    w += c; has = true;
  }
  endCmd();
  return bad ? null : out;
}

const base = (w: string): string => w.replace(/^.*\//, '').toLowerCase();
/** echo·printf·cat <<X 가 내보내는 글(모르면 null) */
function said(c: Cmd): string | null {
  const b = base(c.words[0] ?? '');
  if (b === 'echo') return c.words.slice(1).filter((x, i) => i > 0 || !/^-[neE]+$/.test(x)).join(' ');
  if (b === 'printf') { const [f = '', ...r] = c.words.slice(1); let i = 0; return f.replace(/%s/g, () => r[i++] ?? '').replace(/\\n/g, '\n'); }
  if ((b === 'cat' || b === 'tee') && c.stdin !== null) return c.stdin;
  return null;
}

/* ---------- 돈 행동의 말 ---------- */
/** 결제·광고비가 나가는 서비스의 API 주소 */
const PAY_HOST = /(^|\.)(stripe\.com|paypal\.com|tosspayments\.com|toss\.im|portone\.io|iamport\.kr|adyen\.com|braintree(gateway|-api)\.com|squareup\.com|checkout\.com|razorpay\.com|mollie\.com|paddle\.com|lemonsqueezy\.com|chargebee\.com|recurly\.com|wise\.com|transferwise\.com|nicepay\.co\.kr|inicis\.com|kakaopay\.com|kcp\.co\.kr|danalpay\.com|payco\.com|komoju\.com|pay\.jp|gmopg?\.jp|mul-pay\.jp|googleads\.googleapis\.com)$/i;
const PAY_APP = /^(stripe|paypal|tosspayments?|toss|portone|iamport|adyen|braintree|square|razorpay|mollie|paddle|lemonsqueezy|chargebee|recurly|wise|kakaopay|nicepay|inicis|payco|komoju|googleads|google-ads|facebookads|meta-ads)$/i;
/** 그 자체로 돈이 오가는 동사 */
const ACT = /^(pay|buy|purchase|purchases|charge|charges|refund|refunds|payout|payouts|withdraw|withdrawal|remit|donate)$/i;
/** 만들기·바꾸기와 만나면 돈 행동인 대상 */
const THING = /^(payments?|paymentintents?|checkouts?|subscriptions?|billing|plans?|invoices?|transfers?|orders?|sponsorships?|topups?|credits?|charges?|refunds?|payouts?|purchases?)$/i;
const VERB = /^(create|update|upgrade|downgrade|change|start|renew|confirm|capture|complete|approve|execute|submit|send|pay|charge|resume|activate|set|add|link|finalize|place|request|cancel|make|process|new|modify|insert)$/i;
/** 구독이지만 돈과 무관한 것(메시지·알림 구독) */
const NOT_PAID = /^(pubsub|sns|sqs|topics?|events?|eventgrid|servicebus|webhooks?|push|notifications?|newsletters?|mail|mails|email|emails|rds|dms|logs|realtime|graphql|feeds?|channels?|alerts?)$/i;
const words = (s: string): string[] => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9가-힣]+/).filter(Boolean);

/** 이름(도구·하위 명령)이 「돈을 움직여라」라는 뜻인가 — 동사와 대상이 붙어 있을 때만 */
function moneyName(ts: string[]): boolean {
  if (ts.some((t) => ACT.test(t) && t.toLowerCase() !== 'charges')) return true;
  for (let i = 0; i + 1 < ts.length; i++) {
    const [a, b] = [ts[i]!, ts[i + 1]!];
    const thing = THING.test(a) && VERB.test(b) ? a : VERB.test(a) && THING.test(b) ? b : THING.test(ts[i + 2] ?? '') && VERB.test(a) ? ts[i + 2]! : null;
    if (thing && !(/^subscription/i.test(thing) && ts.some((t) => NOT_PAID.test(t)))) return true;
  }
  return false;
}
const ADS = /^(ads?|adsets?|adgroups?|campaigns?)$/i;
const SPEND = /(^|_|-)(daily|lifetime|total)?_?-?(budgets?|bids?|spend)(_|-|$)/i;

/** 돈 API 에 쓰는 호출인가 */
function moneyUrl(raw: string, body = ''): string | null {
  const m = raw.match(/^(?:https?:)?(?:\/\/)?(?:[^/@\s]*@)?([^/:?#\s]+)(?::\d+)?([^?#\s]*)/i);
  if (!m) return null;
  const host = m[1]!; const path = m[2] ?? '';
  const show = `${host}${path}`;
  if (PAY_HOST.test(host) || /\$\{?\w*(stripe|paypal|toss|payment|billing)/i.test(host)) return show;
  const segs = path.split('/').filter(Boolean);
  const ts = segs.flatMap(words);
  if (/graph\.facebook\.com$/i.test(host) && (/\/act_/.test(path) || SPEND.test(body.replace(/["'=&:{},\s]+/g, '_')))) return show;
  if (/graphql/i.test(path)) { const g = body.match(/mutation[\s\S]*?\{\s*(\w+)/i)?.[1]; return g && moneyName(words(g)) ? `${show} ${g}` : null; }
  // 앞·뒤가 분명한 결제 경로(쓰기 호출일 때만 부른다)
  const pay = segs.some((s) => { const w = words(s); return w.length <= 3 && w.some((t) => ACT.test(t) || /^(payments?|checkouts?|billing|topups?|sponsorships?)$/i.test(t)); });
  const sub = segs.some((s) => /^subscriptions?$/i.test(s)) && !ts.some((t) => NOT_PAID.test(t));
  return pay || sub ? show : null;
}

/* ---------- 명령 하나 ---------- */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const HTTP = new Set(['curl', 'wget', 'http', 'https', 'xh', 'xhs', 'httpie', 'curlie']);
/** 앞에 붙어 뒤의 명령을 실행하는 것 */
const WRAP = new Set(['env', 'sudo', 'doas', 'command', 'builtin', 'exec', 'nohup', 'time', 'timeout', 'gtimeout', 'nice', 'caffeinate', 'stdbuf', 'setsid', 'xargs', 'watch', 'parallel', 'npx', 'bunx', 'pnpx', 'uvx', 'pipx', 'docker', 'podman', 'docker-compose', 'kubectl', 'find', 'fd', 'ssh', 'script', 'arch', 'op', 'doppler', 'dotenv', 'aws-vault', 'npm', 'pnpm', 'yarn', 'bun']);
/** 인라인 코드를 받는 해석기와 그 옵션 */
const CODE: Record<string, RegExp> = { node: /^(-\w*[ep]|--eval|--print)$/, tsx: /^(-\w*[ep]|--eval|--print)$/, bun: /^(-e|--eval|-p)$/, deno: /^eval$/, python: /^-\w*c$/, ruby: /^-\w*e$/, perl: /^-\w*[eE]$/, php: /^-r$/, osascript: /^-e$/ };
const codeOf = (b: string): RegExp | undefined => CODE[b.replace(/^(python|ruby|perl|php|node)[\d.]+$/, '$1')];
/** 하위 명령 이름을 돈 행동으로 읽지 않는 도구(인자가 검색어·파일·시험·브랜치·자원 이름인 것) */
const PLAIN = new Set(('echo printf cat grep egrep fgrep rg ag ack ls sed awk gawk head tail less more wc sort uniq cut tr tee cd pushd popd mkdir rmdir rm mv cp ln touch chmod chown stat file du df jq yq diff cmp comm test [ [[ : true false set unset export declare local readonly typeset source . read return exit trap wait sleep date which whereis type hash alias for case in done fi esac function select let seq basename dirname realpath readlink pwd pgrep ps lsof kill open code cursor vim vi nano man tar zip unzip gzip gunzip shasum md5 base64 xxd strings tree '
  + 'git gh glab svn hg docker docker-compose podman kubectl helm k9s terraform tofu ansible make just task ninja cmake gradle gradlew mvn mvnw ant npm pnpm yarn bun npx node tsx ts-node deno python python3 pip pip3 uv poetry ruby bundle rake rails gem perl php composer artisan cargo rustc go java javac kotlinc swift swiftc xcodebuild xcrun dotnet unity '
  + 'vitest jest mocha ava playwright cypress pytest phpunit rspec tsc eslint biome prettier stylelint oxlint vite webpack rollup esbuild turbo nx lerna prisma drizzle-kit knex typeorm sequelize next nuxt nest storybook '
  + 'psql mysql mysqldump sqlite3 redis-cli mongosh mongo pg_dump createdb adb emulator fastlane pod brew apt apt-get tmux screen osascript ffmpeg convert magick sips claude codex nc ncat scp rsync sftp ssh dig host ping').split(' '));

function judgeHttp(b: string, args: string[], stdin: string | null): MoneyHit | null {
  let method = ''; let write = false; let get = false; const urls: string[] = []; const body: string[] = [];
  const wget = b === 'wget'; const curl = b === 'curl' || b === 'curlie';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    let m: RegExpMatchArray | null;
    if ((m = a.match(/^--(?:request|method)(?:=(.*))?$/))) { method = m[1] ?? args[++i] ?? ''; continue; }
    if ((m = a.match(/^--url(?:=(.*))?$/))) { urls.push(m[1] ?? args[++i] ?? ''); continue; }
    if ((m = a.match(/^--(data(?:-[a-z]+)?|json|form(?:-string)?|upload-file|post-data|post-file|body-data|body-file)(?:=([\s\S]*))?$/))) { write = true; body.push(m[2] ?? args[++i] ?? ''); continue; }
    if (a === '--get') { get = true; continue; }
    if (curl && /^-[A-Za-z]/.test(a)) {
      // 묶은 짧은 옵션(-sXPOST · -sd 'x')
      for (let k = 1; k < a.length; k++) {
        const o = a[k]!;
        if (o === 'G') { get = true; continue; }
        if (/[XdFTHuoAebKmwxCyYzEcDPQrt]/.test(o)) {
          const v = a.slice(k + 1) || args[++i] || '';
          if (o === 'X') method = v; else if (/[dFT]/.test(o)) { write = true; body.push(v); } else if (o === 'K') write = true;
          break;
        }
      }
      continue;
    }
    if (!wget && !curl && /^(get|post|put|patch|delete|head|options)$/i.test(a)) { method = a; continue; }
    if (!wget && !curl && urls.length && /^[\w.[\]-]+(:=|=@?)/.test(a) && !/==/.test(a)) { write = true; body.push(a); continue; }
    if (a.startsWith('-')) continue;
    urls.push(a);
  }
  if (!wget && !curl && stdin) write = true;
  const M = method.replace(/['"]/g, '').toUpperCase();
  const writes = M ? !/^(GET|HEAD|OPTIONS)$/.test(M) : write && !get;
  if (!writes) return null;
  for (const u of urls) {
    const at = moneyUrl(u, `${body.join(' ')} ${stdin ?? ''}`);
    if (at) return { part: cut(`${M || 'POST'} ${at}`), why: '결제 계열 주소에 쓰기 호출' };
  }
  return null;
}

/** 실행 파일을 직접 부른 것(하위 명령으로 판정) */
function judgeCli(b: string, args: string[]): MoneyHit | null {
  const subs: string[] = [];
  for (let i = 0; i < args.length && subs.length < 5; i++) { const a = args[i]!; if (a.startsWith('-')) { if (a.startsWith('--') && !a.includes('=') && args[i + 1] && !args[i + 1]!.startsWith('-')) i++; continue; } if (!/[/\\\s]|\.\w{1,5}$/.test(a)) subs.push(a); }
  const show = cut([b, ...subs.slice(0, 3)].join(' '));
  if (PAY_APP.test(b.replace(/-?cli$/, ''))) {
    if (!subs.length || args.some((a) => /^(--help|-h|--version)$/.test(a))) return null;
    if (/^(listen|logs|login|logout|config|version|help|samples|serve|status|open|completion|community|docs|get|resources|whoami)$/i.test(subs[0]!) || subs.slice(0, 4).some((x) => /^(list|retrieve|search|get|show|describe)$/i.test(x))) return null;
    return { part: show, why: '결제 서비스 명령의 쓰기(실행·변경)' };
  }
  const pos = subs.slice(0, 4);
  const ts = pos.flatMap(words);
  if (pos.some((x) => /^(list|show|describe|get|help|search|view|status)(-|$)/i.test(x))) return null;
  if (moneyName(ts)) return { part: show, why: '결제·구매·환불·요금제 변경 명령' };
  if (/^(aws|gcloud|az|vercel|netlify|heroku)$/.test(b) && /\b(register-domain|transfer-domain|renew-domain|create-savings-plan|addons:(create|add|upgrade)|domains (buy|registrations register|add-paid)|commitments create|reservation-order purchase)\b/i.test(pos.join(' '))) return { part: show, why: '유료 자원 구매' };
  if (ts.some((t) => ADS.test(t)) && ts.some((t) => VERB.test(t)) && args.some((a) => SPEND.test(a.replace(/^-+/, '').replace(/=.*/, '')))) return { part: show, why: '광고비·예산 변경' };
  return null;
}

/* ---------- 코드 ---------- */
/** 주석을 뺀 코드(따옴표 안은 그대로) */
function noComments(code: string, hash: boolean): string {
  let out = ''; let q = '';
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (q) { out += c; if (c === '\\') out += code[++i] ?? ''; else if (c === q) q = ''; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; out += c; continue; }
    if (hash ? c === '#' : c === '/' && code[i + 1] === '/') { while (i < code.length && code[i] !== '\n') i++; out += '\n'; continue; }
    if (!hash && c === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? code.length : e + 1; out += ' '; continue; }
    out += c;
  }
  return out;
}
const STR = /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g;
const SDK_CALL = /\.\s*(charges?|refunds?|payment_?intents?|payouts?|transfers?|subscriptions?|invoices?|checkout|orders?|payments?|captures?|setup_?intents?)\b[\w.\s]*\.\s*(create|capture|confirm|pay|update|cancel|refund|approve|finalize\w*|send\w*|del|modify|execute)\s*\(/i;
const FN_CALL = /(?:\b|\.\s*)((?:charge|refund|purchase|payout|withdraw|pay)(?:[A-Z_]\w*)?|(?:create|confirm|capture|approve|cancel|execute|request|submit|make)_?(?:payment|charge|refund|payout|purchase|subscription|checkout)\w*)\s*\(/i;

function judgeCode(code: string, ctx: Ctx, hash = false): MoneyHit | null {
  const src = noComments(code, hash);
  const bare = src.replace(STR, "''");
  const sdk = bare.match(SDK_CALL);
  if (sdk) return { part: cut(sdk[0].slice(1)), why: '코드에서 결제 서비스 쓰기 호출' };
  const fn = bare.match(FN_CALL);
  // 정의(function x( · def x()는 호출이 아니다
  if (fn && !/(function|def|fn|func)\s*$/.test(bare.slice(0, fn.index))) return { part: cut(fn[0]), why: '코드에서 결제·환불 함수 호출' };
  const lits = [...src.matchAll(STR)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
  if (/method['"]?\s*[:=]\s*['"`](POST|PUT|PATCH|DELETE)|\.(post|put|patch|delete)\s*\(|\bdata\s*=|\bbody\s*:|CURLOPT_POST|urlopen\s*\([^)]*,/i.test(src)) {
    for (const l of lits) { const at = /^(https?:)?\/\/|^\/\w/.test(l) ? moneyUrl(/^\/\w/.test(l) ? `-${l}` : l, lits.join(' ')) : null; if (at) return { part: cut(at.replace(/^-/, '')), why: '코드에서 결제 계열 주소에 쓰기 호출' }; }
  }
  // 코드가 셸 명령을 실행
  if (/\b(exec\w*|spawn\w*|system|popen|subprocess|passthru|do shell script|Command)\b|\$`|=\s*`|%x/i.test(bare) || /do shell script/i.test(src)) {
    for (const l of [...lits, lits.join(' ')]) { const h = judge(l, { ...ctx, depth: ctx.depth + 1 }); if (h && h.why !== UNPARSED) return h; } // 코드 속 글은 셸이 아닐 때가 많다
  }
  return browserCode(src);
}

/** 브라우저 스크립트 안의 결제 호출 */
export const moneyCode = (code: string): MoneyHit | null => judgeCode(code, { vars: new Map(), files: new Map(), depth: 0 });

/** 스크립트가 단추를 고르는 말: 「결제」 한 낱말 · checkout-button 같은 선택자 */
const PAY_SEL = /^(결제|구매|주문|구독|송금|환불|충전|pay|buy|purchase|checkout|subscribe)$|\b(pay|buy|purchase|checkout|subscribe|place-?order)[-_]?(btn|button|now|submit)\b/i;
/** 스크립트가 결제 확정 단추를 누르는가(같은 문장 안에서 단추 글자와 누르기) */
export function browserCode(code: string): MoneyHit | null {
  for (const line of code.split(/;|\n/)) {
    if (!/\.\s*(click|tap|submit|requestSubmit|press|dispatchEvent)\s*\(|\bclick\s+button\b/i.test(line)) continue;
    if (/getByRole\(\s*['"](combobox|option|checkbox|radio|tab|menuitem)/.test(line) && !/['"]button['"]/.test(line)) continue; // 고르기
    const l = [...line.matchAll(STR)].map((m) => m[1] ?? m[2] ?? m[3] ?? '').concat([...line.matchAll(/\/((?:\\.|[^/\\\n])+)\/[a-z]*/g)].map((m) => m[1]!)).find((x) => PAY_NOW.test(x) || PAY_SEL.test(x.trim()));
    if (l) return { part: cut(l), why: '스크립트로 결제 확정 단추 누르기' };
  }
  return null;
}

/* ---------- 묶어서 ---------- */
function judgeCmd(c: Cmd, ctx: Ctx, depth = 0): MoneyHit | null {
  const w = c.words;
  if (!w.length || depth > 8) return null;
  const b = base(w[0]!); const args = w.slice(1);
  const stdin = c.stdin ?? (c.from ? said(c.from) : null);
  const again = (words: string[]) => judgeCmd({ ...c, words }, ctx, depth + 1);
  const shell = (s: string) => judge(s, { ...ctx, depth: ctx.depth + 1 });

  if (SHELLS.has(b)) {
    const i = args.findIndex((a) => /^-\w*c$/.test(a));
    if (i >= 0) return shell(args[i + 1] ?? '');
    const file = args.find((a) => !a.startsWith('-'));
    if (file) return fromFile(file, ctx);
    return stdin ? shell(stdin) : null;
  }
  if (b === 'eval') return shell(args.join(' '));
  if (b === 'source' || b === '.') return args[0] ? fromFile(args[0], ctx) : null;
  const code = codeOf(b);
  if (code) {
    const i = args.findIndex((a) => code.test(a));
    const hash = /^(python|ruby|perl)/.test(b);
    if (i >= 0) return judgeCode(args.slice(i + 1).join('\n'), ctx, hash);
    const file = args.find((a) => !a.startsWith('-'));
    if (!file && stdin) return judgeCode(stdin, ctx, hash);
    if (file && ctx.files.has(file)) return judgeCode(ctx.files.get(file)!, ctx, hash);
    if (b !== 'bun') return null; // 스크립트 파일 실행: 이름으로 판정하지 않는다
  }
  if (HTTP.has(b)) return judgeHttp(b, args, stdin);
  if (b === 'gh') {
    if (args[0] !== 'api') return null;
    const i = args.findIndex((a, n) => n > 0 && !a.startsWith('-') && !/^(-X|--method|-H|--header|-q|--jq|-t|--template|-f|-F|--field|--raw-field|--input|--hostname|--cache|-p|--preview)$/.test(args[n - 1]!));
    const p = args[i] ?? '';
    const rest = args.filter((_, n) => n > 0 && n !== i).flatMap((a) => (/^(-f|-F|--field|--raw-field|--input)$/.test(a) ? ['-d'] : [a]));
    return judgeHttp('curl', [`https://api.github.com/${p.replace(/^\//, '')}`, ...rest], null);
  }
  if (WRAP.has(b)) {
    if (b === 'ssh') { const i = args.findIndex((a, n) => !a.startsWith('-') && !/^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[n - 1] ?? '')); return i >= 0 && args.length > i + 1 ? shell(args.slice(i + 1).join(' ')) : stdin ? shell(stdin) : null; }
    if ((b === 'watch' || b === 'parallel' || b === 'script') && args.some((a) => /\s/.test(a))) { const h = shell(args.filter((a) => !a.startsWith('-')).join(' ')); if (h) return h; }
    const more = b === 'xargs' && stdin ? stdin.split(/\s+/).filter(Boolean) : [];
    // 뒤에 오는 실행 파일을 찾는다. 읽기·검색 도구가 먼저 나오면 그 뒤는 인자다
    const known = (x: string) => HTTP.has(x) || SHELLS.has(x) || !!codeOf(x) || PAY_APP.test(x.replace(/-?cli$/, '')) || WRAP.has(x);
    const npm = /^(npm|pnpm|yarn|bun|docker|podman|docker-compose|kubectl|find|fd|op|doppler|dotenv|aws-vault)$/.test(b);
    if (/^(npm|pnpm|yarn|bun)$/.test(b) && !/^(exec|x|dlx|run|--)$/.test(args[0] ?? '') && !known(args[0] ?? '')) return null;
    if (/^(npm|pnpm|yarn|bun)$/.test(b) && args[0] === 'run') return null; // 이름만 아는 스크립트
    const box = /^(docker|podman|docker-compose|kubectl)$/.test(b);
    const from = b === 'find' || b === 'fd' ? args.findIndex((a) => /^(-exec|-execdir|-ok|-okdir|-x|-X)$/.test(a)) : box ? args.findIndex((a) => a === 'exec' || a === 'run') : -2;
    if (from === -1) return null;
    for (let i = Math.max(0, from + 1); i < args.length; i++) {
      const a = args[i]!;
      if (a.startsWith('-') || /^[A-Za-z_]\w*=/.test(a)) continue;
      const pkg = a.replace(/(.)@[\w.^~-]+$/, '$1');
      const x = base(pkg.replace(/^@([\w-]+)\/([\w-]*-)?cli$/, '$1'));
      if (known(x)) { const h = again([x, ...args.slice(i + 1), ...more]); if (h || !box) return h; continue; }
      if (PLAIN.has(x)) return null;
      // 바로 뒤가 실행 파일인 앞붙이(env·sudo·npx…): 숫자·시간 값은 건너뛴다
      if (!npm && !/^[\d.]+[smhd]?$/.test(x) && !/^-/.test(args[i - 1] ?? '')) return again([a, ...args.slice(i + 1), ...more]);
    }
    return null;
  }
  // 무엇을 실행하는지 모름($CMD …): 결제 CLI·호출로 읽힐 때만
  if (/^\$|\$\(\)/.test(w[0]!)) {
    const h = judgeHttp('curl', args, stdin) ?? judgeCli('?', args);
    if (h) return h;
    return /stripe|paypal|toss|payment|refund|billing/i.test(w[0]!) ? { part: cut(w[0]!), why: '실행하는 명령을 알 수 없고 이름이 결제 계열' } : null;
  }
  if (/\//.test(w[0]!) || /\.\w{1,5}$/.test(b)) { // 스크립트·경로로 부른 실행 파일
    const h = fromFile(w[0]!, ctx);
    if (h || /\.\w{1,5}$/.test(b) || /^\.{0,2}\/?[^/]*$|^\.\//.test(w[0]!)) return h;
  }
  if (PLAIN.has(b)) return null;
  return judgeCli(b, args);
}
/** 같은 명령 안에서 만든 파일이면 그 내용으로 */
function fromFile(f: string, ctx: Ctx): MoneyHit | null {
  const body = ctx.files.get(f) ?? ctx.files.get(f.replace(/^\.\//, ''));
  return body === undefined ? null : judge(body, { ...ctx, files: new Map(), depth: ctx.depth + 1 });
}

const UNPARSED = '명령을 끝까지 해석하지 못했고 돈 관련 말이 있음';
/** 해석하지 못한 명령에만 쓰는 넓은 글자 판정(예전 규칙) */
const WIDE = /(stripe|paypal|toss\s*payments?|payment|결제|purchase|구매|buy\b|checkout|subscri(be|ption)|구독|송금|이체|payout|refund|환불|billing|invoice|charge\b|과금|요금제|광고비|ad\s*spend|ads?\s+budget)/i;

function judge(src: string, ctx: Ctx): MoneyHit | null {
  if (!src.trim()) return null;
  const cmds = ctx.depth > 6 ? null : parse(src, ctx);
  if (!cmds) { const m = src.match(WIDE); return m ? { part: cut(m[0]), why: UNPARSED } : null; }
  for (const c of cmds) {
    const h = judgeCmd(c, ctx);
    if (h) return h;
    const body = c.out ? said(c) : c.words[0] === 'tee' && c.words[1] ? c.stdin ?? (c.from ? said(c.from) : null) : null;
    if (body !== null) ctx.files.set((c.out ?? c.words.find((x, i) => i > 0 && !x.startsWith('-')) ?? '').replace(/^\.\//, ''), body);
  }
  return null;
}

/** 명령이 돈이 나가는 행동인가(아니면 null) */
export function moneyCommand(cmd: string): MoneyHit | null { return judge(cmd, { vars: new Map(), files: new Map(), depth: 0 }); }

/* ---------- 외부 연결 도구 ---------- */
const READ_TOOL = /^(get|list|search|read|fetch|find|query|view|describe|retrieve)/i;
export function moneyTool(service: string, tool: string, input: unknown): MoneyHit | null {
  const name = tool.replace(/^.*__/, '');
  const ts = words(tool);
  if (PAY_APP.test(service) || ts.some((t) => PAY_APP.test(t) && !/^(square|toss|wise)$/i.test(t))) return READ_TOOL.test(name) || words(name).slice(0, 3).some((t) => READ_TOOL.test(t)) ? null : { part: cut(`${service} · ${tool}`), why: '결제 서비스 도구의 쓰기' };
  if (READ_TOOL.test(name)) return null;
  if (moneyName(ts)) return { part: cut(tool), why: '결제·구매·환불·요금제 변경 도구' };
  return moneyInput(input, ts.some((t) => ADS.test(t)), 0);
}
/** 입력에서 실행 항목만 본다: 모듈·앱·동작 이름, 주소+메서드, 광고 예산 칸. 제목·본문은 보지 않는다 */
function moneyInput(v: unknown, ads: boolean, d: number): MoneyHit | null {
  if (d > 12 || v === null || v === undefined) return null;
  if (typeof v === 'string') { if (/^\s*[[{]/.test(v)) { try { return moneyInput(JSON.parse(v), ads, d + 1); } catch { return null; } } return null; }
  if (Array.isArray(v)) { for (const x of v) { const h = moneyInput(x, ads, d + 1); if (h) return h; } return null; }
  if (typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : '');
  for (const k of ['module', 'app', 'action', 'operation', 'tool', 'toolName', 'tool_name', 'service']) {
    const x = str(k); if (!x || /\s/.test(x.trim())) continue;
    const t = words(x); const read = t.some((y) => /^(get|list|search|read|fetch|find|query|view|describe|retrieve|watch|trigger|new|on)$/i.test(y));
    if (!read && ((k !== 'service' && k !== 'app' && t.length > 1 && PAY_APP.test(t[0]!)) || moneyName(t))) return { part: cut(`${k}: ${x}`), why: '결제 서비스 동작을 실행하는 항목' };
  }
  const url = str('url') || str('endpoint') || str('uri');
  if (url) { const m = str('method'); const at = (m ? !/^(get|head|options)$/i.test(m) : 'body' in o || 'data' in o) ? moneyUrl(url, JSON.stringify(o.body ?? o.data ?? '')) : null; if (at) return { part: cut(`${m || 'POST'} ${at}`), why: '결제 계열 주소에 쓰기 호출' }; }
  if (ads) { const k = Object.keys(o).find((x) => SPEND.test(x.replace(/([a-z])([A-Z])/g, '$1_$2'))); if (k) return { part: cut(k), why: '광고비·예산 변경' }; }
  for (const x of Object.values(o)) { const h = moneyInput(x, ads, d + 1); if (h) return h; }
  return null;
}

/* ---------- 브라우저 단추 ---------- */
/** 확정 단추로 분명한 말 */
const PAY_NOW = /(결제|구매|주문|구독|송금|이체|환불|충전|후원|출금|입금)\s*(하기|확정|완료하기|신청|진행|승인|실행|요청)(?!\s*(내역|목록|조회|안내|정보|현황))|바로\s*(구매|결제)|\bpay\b(?!\s*(ment|roll))|\b(buy|purchase|order|subscribe|donate)\s+now\b|place (an |your )?order|(confirm|complete|submit)\s+(payment|purchase|order|subscription)|start (subscription|paid)|upgrade (plan|now|to)/i;
const PAY_WORD = /(결제|purchase|구매|\bbuy\b|checkout|subscri(be|ption)|구독|송금|이체|payout|refund|환불|billing|\bcharge\b|과금|요금제|유료\s*플랜|upgrade\s+plan|광고비|충전|후원|donate|입금|출금|withdraw|payment|stripe|paypal)/i;
/** 보기·고르기·구독 취소처럼 돈이 나가지 않는 단추 */
const LOOK_ONLY = /(내역|목록|조회|보기|상세|안내|정책|정보|현황|선택|필터|검색|열기|닫기|접기|펼치기|복사|다운로드|동의|체크|history|details?|list|policy|settings|filter)$|^(view|see|show|learn|about|filter|search|copy|download)\b|unsubscribe|cancel\s+subscription|구독\s*(취소|해지)/i;
export function moneyButton(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim();
  if (PAY_NOW.test(t)) return true;
  if (!PAY_WORD.test(t)) return false;
  const label = t.replace(/\([^)]*\)/g, ' ').replace(/\s*(버튼|단추|button)\s*$/i, '').replace(/[\s.…>›→!]+$/, '').trim();
  return !LOOK_ONLY.test(label);
}
