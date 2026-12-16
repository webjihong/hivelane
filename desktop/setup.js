/* 처음 실행 안내 화면 동작 (preload.cjs 의 window.hl 을 쓴다) */
const $ = (id) => document.getElementById(id);
const mark = (id, cls) => { const el = $(id); el.classList.remove('ok', 'need', 'opt'); if (cls) el.classList.add(cls); };
const button = (label, onClick) => { const b = document.createElement('button'); b.textContent = label; b.onclick = onClick; return b; };

/* 언어: main.mjs 가 ?lang=ko|en 으로 넘긴다(기본 영어). 한국어면 setup.html 의 data-ko 글로 바꾼다 */
const LANG = new URLSearchParams(location.search).get('lang') === 'ko' ? 'ko' : 'en';
const L = (ko, en) => (LANG === 'ko' ? ko : en);
if (LANG === 'ko') {
  document.documentElement.lang = 'ko';
  document.title = 'Hivelane 시작하기';
  for (const el of document.querySelectorAll('[data-ko]')) el.textContent = el.dataset.ko;
}
/* 언어 고르기: 앱에 저장하고(메뉴 막대·서버 AI 답변·관제실 화면 기본 언어에도 쓰임) 이 화면을 그 언어로 다시 연다 */
for (const b of document.querySelectorAll('.lang button')) {
  b.setAttribute('aria-checked', String(b.dataset.lang === LANG));
  b.onclick = () => { if (b.dataset.lang !== LANG) void window.hl.setLang(b.dataset.lang); };
}

async function refresh() {
  const s = await window.hl.status();
  // git
  mark('s-git', s.git ? 'ok' : 'need');
  $('d-git').textContent = s.git
    ? L(`${s.git} — 준비됨`, `${s.git} — ready`)
    : L('없습니다. 「설치」를 누르면 맥의 개발자 도구 설치 창이 뜹니다(몇 분 걸림). 끝나면 「다시 확인」을 누르세요.', 'Not found. Click “Install” to open the macOS developer tools installer (takes a few minutes). When it finishes, click “Check again”.');
  $('b-git').replaceChildren(...(s.git ? [] : [button(L('설치', 'Install'), () => window.hl.installCLT()), button(L('다시 확인', 'Check again'), refresh)]));
  // tailscale
  mark('s-ts', s.tailscale && s.tailscale !== 'installed' ? 'ok' : 'opt');
  if (!s.tailscale) {
    $('d-ts').textContent = L('없어도 맥에서는 쓸 수 있습니다. 휴대폰으로 보려면 Tailscale 을 설치하고 로그인하세요.', 'Not required on the Mac. To use it from your phone, install Tailscale and log in.');
    $('b-ts').replaceChildren(button(L('받으러 가기', 'Download'), () => window.hl.link('https://tailscale.com/download/mac')));
  } else if (s.tailscale === 'installed') {
    $('d-ts').textContent = L('설치되어 있습니다. 서버를 시작한 뒤 「휴대폰 연결」을 누르면 내 기기들에서만 열리는 주소가 생깁니다.', 'Installed. After the server starts, click “Connect phone” to get an address that opens only on your own devices.');
    $('b-ts').replaceChildren(button(L('휴대폰 연결', 'Connect phone'), async () => {
      const r = await window.hl.tailscale();
      $('msg').className = r.ok ? 'msg' : 'msg err';
      $('msg').textContent = r.ok ? L(`휴대폰에서: ${r.url ?? '(tailscale serve status 확인)'}`, `On your phone: ${r.url ?? '(see tailscale serve status)'}`) : L(`연결 실패: ${r.error}`, `Connection failed: ${r.error}`);
      /* ---------- AI 실행 파일(Claude Code) 받기 — 서버가 받고 이 화면은 진행만 보여 준다 ---------- */
const mb = (n) => (n / 1048576).toFixed(0);
function left(b) {
  if (!b.startedAt || !b.total || b.got <= 0) return '';
  const sec = (Date.now() - Date.parse(b.startedAt)) / 1000;
  const rate = b.got / Math.max(1, sec);
  const s = Math.max(0, Math.round((b.total - b.got) / Math.max(1, rate)));
  return s >= 60 ? L(` · 약 ${Math.ceil(s / 60)}분 남음`, ` · about ${Math.ceil(s / 60)} min left`) : L(` · 약 ${s}초 남음`, ` · about ${s}s left`);
}
function showBin(b) {
  const bar = $('bar-bin');
  if (!b) return;
  if (b.state === 'ok') {
    mark('s-bin', 'ok'); bar.hidden = true; $('b-bin').replaceChildren();
    $('d-bin').textContent = L(`준비됨 (버전 ${b.version ?? '?'}${b.source === 'installed' ? ' · 설치된 패키지' : ''})`, `Ready (version ${b.version ?? '?'}${b.source === 'installed' ? ' · installed package' : ''})`);
  } else if (b.state === 'error') {
    mark('s-bin', 'need'); bar.hidden = true;
    $('d-bin').textContent = L(`받지 못했습니다: ${b.error ?? ''} — 인터넷 연결을 확인하고 「다시 시도」를 누르세요. 회사망에서 막히면 가이드의 「수동 설치」를 따르세요. 관제실은 그대로 열 수 있고, AI 실행만 받을 때까지 기다립니다.`, `Download failed: ${b.error ?? ''} — Check your internet connection and click “Retry”. If your network blocks it, follow “Manual install” in the guide. You can still open the control room; only AI runs wait until it is downloaded.`);
    $('b-bin').replaceChildren(button(L('다시 시도', 'Retry'), async () => { const r = await window.hl.binariesRetry('claude'); showBin(r?.claude ?? null); if (await waitBinaries()) await window.hl.open(); }), button(L('수동 설치', 'Manual install'), () => window.hl.link(L('https://github.com/webjihong/hivelane/blob/main/docs/ko/MAC_APP.md#ai-executables', 'https://github.com/webjihong/hivelane/blob/main/docs/MAC_APP.md#ai-executables'))));
  } else {
    mark('s-bin', null); bar.hidden = false;
    bar.firstElementChild.style.width = b.total ? `${Math.min(100, (b.got / b.total) * 100).toFixed(1)}%` : '0%';
    $('d-bin').textContent = b.state === 'downloading'
      ? L(`내려받는 중 ${mb(b.got)} / ${b.total ? mb(b.total) : '?'} MB${left(b)}`, `Downloading ${mb(b.got)} / ${b.total ? mb(b.total) : '?'} MB${left(b)}`)
      : L('받기를 기다리는 중…', 'Waiting to download…');
    $('b-bin').replaceChildren();
  }
}
/** 서버가 Claude 실행 파일을 받을 때까지(실패면 false — 다시 시도·수동 설치 안내를 남긴다) */
async function waitBinaries() {
  for (;;) {
    const all = await window.hl.binaries();
    const b = all?.claude ?? null;
    if (!all) return true; // 옛 서버(이 기능 없음) — 바로 열기
    showBin(b);
    if (b?.state === 'ok') return true;
    if (b?.state === 'error') { $('msg').textContent = ''; return false; }
    await new Promise((r) => setTimeout(r, 700));
  }
}

void refresh().then(async () => { const all = await window.hl.binaries(); if (all?.claude) showBin(all.claude); });
    }));
  } else {
    $('d-ts').textContent = L(`휴대폰에서: ${s.tailscale}`, `On your phone: ${s.tailscale}`);
    $('b-ts').replaceChildren(button(L('주소 복사', 'Copy address'), async () => { await window.hl.copy(s.tailscale); $('msg').className = 'msg'; $('msg').textContent = L('주소를 복사했습니다. 휴대폰으로 보내 여세요.', 'Address copied. Send it to your phone and open it.'); }));
  }
  // 서버
  mark('s-server', s.server ? 'ok' : 'need');
  $('d-server').textContent = s.server
    ? L(`실행 중 (${s.service === 'app' ? '이 앱이 관리' : s.service === 'other' ? '다른 방식으로 설치됨' : '등록 없음'}) · 데이터 ${s.data}`,
      `Running (${s.service === 'app' ? 'managed by this app' : s.service === 'other' ? 'installed another way' : 'not registered'}) · data ${s.data}`)
    : L(`아직 없습니다. 설치하면 맥에 로그인할 때마다 자동으로 켜지고, 앱을 닫아도 계속 돌아갑니다. 데이터: ${s.data}`,
      `Not installed yet. Once installed it starts automatically when you log in to your Mac and keeps running even if you close the app. Data: ${s.data}`);
  const btn = $('install');
  btn.disabled = !s.git;
  btn.textContent = s.server ? L('관제실 열기', 'Open control room') : L('서버 설치하고 시작', 'Install server and start');
  btn.onclick = s.server ? () => window.hl.open() : install;
}

async function install() {
  const btn = $('install');
  btn.disabled = true;
  $('msg').className = 'msg';
  $('msg').textContent = L('서버를 설치하고 켜는 중… (최대 30초)', 'Installing and starting the server… (up to 30 seconds)');
  const r = await window.hl.install();
  if (r.ok) {
    $('msg').textContent = L('서버가 켜졌습니다. AI 실행 파일을 받는 중…', 'Server started. Downloading the AI executable…');
    if (await waitBinaries()) { await window.hl.open(); return; }
    btn.disabled = false;
    btn.textContent = L('관제실 열기', 'Open control room');
    btn.onclick = () => window.hl.open();
    return;
  }
  $('msg').className = 'msg err';
  $('msg').textContent = L(`서버가 응답하지 않습니다. ${r.error ?? ''}\n기록: ${r.log}/launchd.err.log`, `The server is not responding. ${r.error ?? ''}\nLog: ${r.log}/launchd.err.log`);
  btn.disabled = false;
}

void refresh();
