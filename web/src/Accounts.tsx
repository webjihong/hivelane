import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { copyWithToast } from './copy.ts';
import type { AccountSwitchView, AiAccountView, AuthLoginView, Provider, StateSnapshot } from '../../shared/types.ts';
import { act, api, refreshState, route, toast, useBox, type Route } from './store.ts';
import { apiAtLeast } from './compat.ts';
import { Section } from './ui.tsx';
import { t, tn, locale, weekdays } from './i18n.ts';
import { onLogin } from './chan.ts';

/** 템플릿 편집 등에서 고를 계정 목록(이름·종류) */
export function useAccountList(): { id: string; name: string; provider: Provider }[] {
  const [list, setList] = useState<{ id: string; name: string; provider: Provider }[]>([]);
  useEffect(() => { void api<{ accounts: AiAccountView[] }>('/api/accounts').then((r) => setList(r.accounts.map((a) => ({ id: a.id, name: a.name, provider: a.provider })))).catch(() => {}); }, []);
  return list;
}

/** 로그인 만료까지 남은 날(7일 안일 때만 · 하루 안이면 1). 만료일을 모르거나 이미 지났으면 null */
export function expirySoon(iso: string | null | undefined, now = Date.now()): number | null {
  const left = Date.parse(iso ?? '') - now;
  return left > 0 && left <= 7 * 86_400_000 ? Math.ceil(left / 86_400_000) : null;
}
export const soonText = (n: number): string => (n <= 1 ? t('하루 안에 로그인 만료') : t('{n}일 뒤 로그인 만료', { n }));

/** 로그인하다 다른 화면으로 가도(휴대폰에서 앱을 오가면 첫 화면으로 돌아오기도 함) 이어서 할 수 있게 위에 알린다 */
export function LoginBanner({ snap, r }: { snap: StateSnapshot | null; r: Route }) {
  if (r.name === 'settings' && r.tab?.startsWith('accounts')) return null;
  const accs = snap?.acctUsage?.accounts;
  const a = accs?.find((x) => x.loginWaiting);
  if (!a) {
    // 로그인이 풀려 팀·총괄이 기다리는 계정(다른 계정으로 바꿔 쓰는 중이면 기다리지 않으므로 띄우지 않는다)
    const held = snap?.teams?.filter((x) => onLogin(x)).length ?? 0;
    const b = accs?.find((x) => x.blockedAt && (held || Object.values(snap?.acctUsage?.lead ?? {}).includes(x.id)));
    if (!b) return null;
    return (
      <div className="restart-bar bin-bar err" role="alert">
        <b>{t('지금 막힌 계정은 「{name}」입니다', { name: b.name })}</b>
        <span>{held ? t('로그인이 풀려 팀 {n}개가 기다립니다. 로그인하면 이어서 합니다', { n: held }) : t('로그인이 풀려 기다립니다. 로그인하면 이어서 합니다')}</span>
        <a href={`#settings/accounts/${b.id}`}>{t('로그인하기')}</a>
      </div>
    );
  }
  return (
    <div className="restart-bar bin-bar" role="status">
      <b>{t('「{name}」 로그인 진행 중', { name: a.name })}</b>
      <a href={`#settings/accounts/${a.id}`}>{t('이어서 하기')}</a>
    </div>
  );
}

/** 핵심만 보이고 나머지는 「자세히」 */
function More({ children, open = false }: { children: ReactNode; open?: boolean }) {
  return <details className="acc-more small muted" open={open}><summary>{t('자세히')}</summary><div>{children}</div></details>;
}

/** 설정 › AI 계정: Claude 계정 여러 개 · 계정별 로그인·사용량 · 기본 계정·총괄 계정 */
export function AccountsSection({ snap, ro: remote }: { snap: StateSnapshot; ro: boolean }) {
  // 원격(주인)에서도 로그인·계정 고르기·전환은 된다. 추가·이름·지우기·API 키는 맥에서만. 옛 서버면 예전처럼 보기만
  const ro = remote && !apiAtLeast(snap, 20);
  const [list, setList] = useState<AiAccountView[] | null>(null);
  const [sw, setSw] = useState<AccountSwitchView>({ overrides: [], suggestions: [] });
  const [name, setName] = useState('');
  const [prov, setProv] = useState<Provider>('claude');
  const [hiddenDefault, setHiddenDefault] = useState(false);
  const load = useCallback(() => api<{ accounts: AiAccountView[]; switch: AccountSwitchView; hiddenDefault?: boolean }>('/api/accounts').then((r) => { setList(r.accounts); setSw(r.switch); setHiddenDefault(!!r.hiddenDefault); }).catch(() => {}), []);
  useEffect(() => { void load(); }, [load, snap.settings.defaultAccount, snap.settings.poAccount]);
  // 로그인 중(끝난 뒤 어느 계정인지 확인하는 동안 포함)이면 1초마다, 아니면 30초마다 새로 읽는다
  const waiting = list?.some((a) => a.loginFlow.phase === 'waiting' || checking(a)) ?? false;
  // 다른 앱(로그인 페이지)에서 돌아오면 바로
  useEffect(() => { const f = () => { if (document.visibilityState === 'visible') void load(); }; document.addEventListener('visibilitychange', f); return () => document.removeEventListener('visibilitychange', f); }, [load]);
  useEffect(() => { const timer = setInterval(() => void load(), waiting ? 1000 : 30_000); return () => clearInterval(timer); }, [load, waiting]);

  const save = (patch: Record<string, unknown>, ok: string) => act(async () => { await api('/api/settings', 'PUT', patch); await refreshState(); await load(); }, ok);
  // 탭: 'set'(기본·전환) · 계정 id · 'add'(계정 추가)
  // 주소(#settings/accounts/<id>)에 남겨 새로 고쳐도, 알림·사이드바에서 와도 그 계정이 열린다
  const r = useBox(route);
  const asked = r.name === 'settings' && r.tab?.startsWith('accounts/') ? r.tab.slice(9) : null;
  const [tab, setTabOnly] = useState<string>(asked ?? 'set');
  useEffect(() => { if (asked) setTabOnly(asked); }, [r]);
  const setTab = (id: string) => { setTabOnly(id); history.replaceState(null, '', id === 'set' ? '#settings/accounts' : `#settings/accounts/${id}`); };
  // 로그인하던 계정이 있으면 그 탭부터(처음 한 번)
  const first = useRef(true);
  useEffect(() => { if (!list || !first.current) return; first.current = false; const w = list.find((a) => a.loginFlow.phase === 'waiting'); if (w && !asked) setTab(w.id); }, [list]);
  const add = () => act(async () => { const r = await api<{ account: { id: string } }>('/api/accounts', 'POST', { name: name.trim(), provider: prov }); setName(''); await load(); setTab(r.account.id); }, t('계정을 추가했습니다. 「로그인」을 눌러 {p} 계정에 연결하세요', { p: prov === 'codex' ? 'ChatGPT(Codex)' : 'Claude' }));
  const accounts = list ?? [];
  const claudeAccounts = accounts.filter((a) => a.provider === 'claude');
  // 지운 계정 탭에 머물러 있으면 설정 탭으로
  const cur = tab === 'set' || tab === 'add' || accounts.some((a) => a.id === tab) ? tab : 'set';
  // 휴대폰은 탭 줄이 옆으로 굴러가므로 고른 탭이 보이게
  const tabs = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = tabs.current; const on = el?.querySelector<HTMLElement>('button.on'); if (el && on) el.scrollLeft = on.offsetLeft - el.offsetLeft - 24; }, [cur, !list]);
  const peak = (a: AiAccountView) => Math.max(0, ...(a.usage?.windows ?? []).map((w) => w.pct));
  const tabBtn = (id: string, body: ReactNode) => (
    <button key={id} type="button" role="tab" aria-selected={cur === id} className={cur === id ? 'on' : ''} onClick={() => setTab(id)}>{body}</button>
  );

  return (
    <Section title={t('AI 계정')} sub={t('팀·총괄이 쓸 Claude·Codex 계정을 여러 개 두고 역할마다 고릅니다')}>
      <div ref={tabs} className="acc-tabs" role="tablist" aria-label={t('AI 계정')}>
        {tabBtn('set', t('기본·전환'))}
        {accounts.map((a) => tabBtn(a.id, <>
          <span className="acc-dot" style={{ background: a.usage?.login?.loggedIn ? pctTone(peak(a)) : 'var(--line)' }} aria-hidden />
          {a.name}{a.isDefault && <span className="acc-tag">{t('기본')}</span>}
          {a.usage?.windows.length ? <span className="mono acc-pct">{Math.round(peak(a))}%</span> : null}
        </>))}
        {!remote && tabBtn('add', t('+ 계정 추가'))}
      </div>

      <div className="acc-list">
      {cur === 'set' && <>
      <HowItWorks snap={snap} list={accounts} sw={sw} hiddenDefault={hiddenDefault} />
      <div className="panel stack-s">
        <div className="set-row">
          <label htmlFor="acc-default">{t('기본 계정')}<small>{t('역할에 계정을 고르지 않으면 이 계정을 씁니다')}</small></label>
          <span className="set-v">
            <select id="acc-default" disabled={ro || !list} value={claudeAccounts.find((a) => a.isDefault)?.id ?? snap.settings.defaultAccount} onChange={(e) => void save({ defaultAccount: e.target.value }, t('기본 계정을 바꿨습니다'))}>
              {/* 기본·총괄 계정은 Claude 만(Codex 는 독립 세션 팀원 전용) */}
              {claudeAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </span>
        </div>
        <div className="set-row">
          <label htmlFor="acc-po">{t('총괄 계정')}<small>{t('바꿔도 하던 대화를 그대로 이어 갑니다')}</small></label>
          <span className="set-v">
            <select id="acc-po" disabled={ro || !list} value={snap.settings.poAccount ?? ''} onChange={(e) => void save({ poAccount: e.target.value || null }, t('총괄 계정을 바꿨습니다'))}>
              <option value="">{t('기본 계정 따라감')}</option>
              {claudeAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </span>
        </div>
      </div>

      <SwitchPanel snap={snap} ro={ro} list={accounts} sw={sw} reload={load} onLogin={(id) => { setTab(id); window.scrollTo(0, 0); void act(async () => { await api(`/api/accounts/${encodeURIComponent(id)}/login`, 'POST', {}); await load(); }); }} />
      </>}

      {accounts.filter((a) => a.id === cur).map((a) => <AccountCard key={a.id} a={a} ro={ro} remote={remote} reload={load} onDefault={() => void save({ defaultAccount: a.id }, t('{name} 을(를) 기본 계정으로 정했습니다', { name: a.name }))} />)}

      {cur === 'add' && !remote && (
        <div className="panel stack-s">
          <div className="acc-kind-h">{t('어떤 계정을 추가할까요?')}</div>
          <div className="acc-kinds" role="radiogroup" aria-label={t('계정 종류')}>
            {([
              ['claude', 'Claude', t('Anthropic · claude.ai 로그인'), t('총괄·PM·모든 팀원이 쓸 수 있습니다')],
              ['codex', 'Codex', t('OpenAI · ChatGPT 로그인 또는 API 키'), t('PM 이 일을 맡기는 「독립 세션」 팀원만 · 작업 폴더 샌드박스·네트워크 끔')],
            ] as const).map(([v, title, sub, note]) => (
              <button key={v} type="button" role="radio" aria-checked={prov === v} className={`acc-kind${prov === v ? ' on' : ''}`} onClick={() => setProv(v)}>
                <span className="acc-kind-t">{title}</span>
                <span className="acc-kind-s">{sub}</span>
                <span className="acc-kind-n">{note}</span>
              </button>
            ))}
          </div>
          <div className="acc-name">
            <label htmlFor="acc-new" className="acc-kind-h">{t('이름')}</label>
            <div className="acc-name-row">
              <input id="acc-new" className="acc-name-in" value={name} maxLength={40} placeholder={prov === 'codex' ? t('예: 회사 Codex') : t('예: 회사 계정')} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) void add(); }} />
              <button className="btn primary acc-name-btn" type="button" disabled={!name.trim()} onClick={() => void add()}>{t('{p} 계정 추가', { p: prov === 'codex' ? 'Codex' : 'Claude' })}</button>
            </div>
            <small className="muted">{t('회사·개인처럼 구분할 이름입니다. 추가하면 그 계정 탭으로 옮겨 가니 「로그인」을 누르세요.')}</small>
          </div>
          <div className="small muted">
            {tn('계정마다 로그인 정보를 따로 둡니다({code}). 역할에 쓸 계정은 {a}에서 고릅니다.', { code: <code className="mono">~/.hivelane/accounts/…</code>, a: <a href="#templates">{t('팀 템플릿')}</a> })}{' '}
            {t('Agent 도구로 부르는 팀원은 PM 과 같은 계정을 씁니다. 같은 사람이 구독을 여러 개 만들어 사용 한도를 피하는 것은 서비스 약관에 어긋날 수 있습니다.')}
          </div>
        </div>
      )}
      </div>
    </Section>
  );
}

/** 초기화 시각: 「11/26 (수) 06:00」 처럼 짧게 한 줄로 */
function resetText(iso: string): string {
  const d = new Date(iso);
  const wd = weekdays()[d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()} (${wd}) ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function pctTone(p: number): string { return p >= 90 ? 'var(--crit)' : p >= 70 ? 'var(--warn)' : 'var(--good)'; }

/** 로그인은 끝났고 어느 계정인지 확인하는 중(기록이 아직 안 옴) */
const checking = (a: AiAccountView): boolean => a.loginFlow.phase === 'done' && !!a.loginFlow.startedAt && a.lastLogin !== undefined && (a.lastLogin?.at ?? '') < a.loginFlow.startedAt;

/** 로그인 단계 안내: 상태는 서버에 있어 다른 앱에 다녀오거나 새로 고쳐도 그대로 이어진다 */
function LoginSteps({ a, base, remote, reload }: { a: AiAccountView; base: string; remote: boolean; reload: () => Promise<unknown> }) {
  const flow = a.loginFlow;
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (flow.codeError) setSent(false); }, [flow.codeError]);
  const send = () => act(async () => { setSent(true); try { await api(`${base}/login/code`, 'POST', { code }); } catch (e) { setSent(false); throw e; } setCode(''); await reload(); });
  const cancel = () => act(async () => { await api(`${base}/login/cancel`, 'POST', {}); await reload(); });
  const paste = async () => {
    try { const v = (await navigator.clipboard.readText()).trim(); if (!v) throw new Error('empty'); setCode(v.slice(0, 2000)); }
    catch { input.current?.focus(); toast(t('클립보드를 읽지 못했습니다. 칸을 길게 눌러 붙여 넣으세요'), 'info'); }
  };
  const open = flow.url ? <a className="btn primary" href={flow.url} target="_blank" rel="noreferrer">{t('로그인 페이지 열기')}</a> : <span className="muted">{t('로그인 주소 받는 중…')}</span>;
  const foot = (min: number) => <p className="au-foot small muted"><span>{t('다른 앱에 다녀와도 이어집니다 · {n}분 안에 끝내세요 · 취소해도 지금 로그인은 그대로입니다', { n: min })}</span><button type="button" className="btn" onClick={() => void cancel()}>{t('취소')}</button></p>;
  if (a.provider === 'codex') {
    return (
      <div className="au-flow">
        <ol className="au-steps">
          <li>{t('이 일회용 코드를 복사합니다')}
            <div className="au-code">{flow.userCode ? <><b className="mono au-user">{flow.userCode}</b><button type="button" className="btn" onClick={(e) => void copyWithToast(flow.userCode, { select: e.currentTarget.previousElementSibling })}>{t('복사')}</button></> : <span className="muted">{t('코드 받는 중…')}</span>}</div></li>
          <li>{t('ChatGPT 계정으로 로그인하고 코드를 넣습니다')}<div className="au-code">{open}</div></li>
          <li>{t('승인하면 저절로 끝납니다')}</li>
        </ol>
        {foot(15)}
      </div>
    );
  }
  return (
    <div className="au-flow">
      <ol className="au-steps">
        <li>{t('이 계정으로 쓸 Claude 계정으로 로그인하고 「승인」')}<div className="au-code">{open}</div></li>
        <li>{t('나온 코드를 복사해 돌아와 붙여 넣기')}{!remote && <span className="small muted"> · {t('맥 브라우저면 코드 없이 끝나기도 합니다')}</span>}
          <div className="au-code">
            <input ref={input} value={code} onChange={(e) => setCode(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && code.trim().length >= 4) void send(); }} placeholder={t('인증 코드 붙여 넣기')} aria-label={t('인증 코드')} autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} />
            <button className="btn" type="button" onClick={() => void paste()}>{t('붙여넣기')}</button>
            <button className="btn primary" type="button" disabled={code.trim().length < 4 || sent} onClick={() => void send()}>{sent ? t('확인 중…') : t('보내기')}</button>
          </div>
          {flow.codeError && <p className="crit-t small" role="alert">{flow.codeError}</p>}
        </li>
      </ol>
      {foot(10)}
    </div>
  );
}

function AccountCard({ a, ro, remote, reload, onDefault }: { a: AiAccountView; ro: boolean; remote: boolean; reload: () => Promise<unknown>; onDefault: () => void }) {
  const [key, setKey] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const codex = a.provider === 'codex';
  const builtin = a.id === 'default' || a.id === 'codex';
  const login = a.usage?.login ?? null;
  const flow: AuthLoginView = a.loginFlow;
  const base = `/api/accounts/${encodeURIComponent(a.id)}`;
  const start = () => act(async () => { await api(`${base}/login`, 'POST', {}); await reload(); });
  const last = a.lastLogin ?? null;
  const refresh = () => act(async () => { await api(`${base}/refresh`, 'POST', {}); await reload(); }, t('사용량을 새로 읽었습니다'));
  const remove = () => { if (confirm(t('{name} 계정을 지울까요? 이 계정을 쓰던 역할·총괄은 기본 계정으로 돌아갑니다.', { name: a.name }))) void act(async () => { await api(base, 'DELETE'); await refreshState(); await reload(); }, t('계정을 지웠습니다')); };
  const rename = () => act(async () => { await api(base, 'PATCH', { name: renaming }); setRenaming(null); await reload(); }, t('이름을 바꿨습니다'));
  const sendKey = () => act(async () => { await api(`${base}/apikey`, 'POST', { key }); setKey(''); await reload(); }, t('API 키로 로그인했습니다'));

  return (
    <div className="panel stack-s">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div>
          {renaming !== null
            ? <span className="row"><input value={renaming} maxLength={40} onChange={(e) => setRenaming(e.target.value)} aria-label={t('계정 이름')} /><button className="btn" type="button" onClick={() => void rename()}>{t('저장')}</button><button className="btn ghost" type="button" onClick={() => setRenaming(null)}>{t('취소')}</button></span>
            : <b>{a.name}</b>}
          {a.isDefault && <span className="chip" style={{ marginLeft: 6 }}>{t('기본')}</span>}
          <span className="chip" style={{ marginLeft: 6 }}>{codex ? 'Codex' : 'Claude'}</span>
          <div className="small muted">
            {login?.loggedIn ? <>{t('로그인됨')}{login.method && codex ? ` · ${login.method === 'chatgpt' ? 'ChatGPT' : login.method}` : ''}{login.email ? ` · ${login.email}` : ''}{a.usage?.plan ? ` · ${a.usage.plan}` : ''}{login.expiresAt ? ` · ${t('{date} 만료', { date: new Date(login.expiresAt).toLocaleDateString(locale()) })}` : ''}</> : <span style={{ color: 'var(--crit)' }}>{t('로그인 필요')}</span>}
            {a.id === 'default' && ` · ${t('이 맥의 Claude Code 로그인(~/.claude)과 같습니다')}`}
            {a.id === 'codex' && ` · ${t('이 맥의 Codex 로그인(~/.codex)과 같습니다')}`}
          </div>
        </div>
        {!ro && (
          <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
            {flow.phase !== 'waiting' && <button className="btn primary" type="button" onClick={() => void start()}>{login?.loggedIn ? t('다시 로그인') : t('로그인')}</button>}
            <button className="btn" type="button" onClick={() => void refresh()}>{t('사용량 새로 읽기')}</button>
            {!codex && !a.isDefault && <button className="btn" type="button" onClick={onDefault}>{t('기본으로')}</button>}
            {!remote && !builtin && renaming === null && <button className="btn ghost" type="button" onClick={() => setRenaming(a.name)}>{t('이름 바꾸기')}</button>}
            {!remote && !builtin && <button className="btn ghost" type="button" onClick={remove}>{t('지우기')}</button>}
          </div>
        )}
      </div>

      {a.blockedAt && <div className="ro-note acc-changed" role="alert">{t('로그인이 풀려 이 계정으로는 새 일을 시작하지 않습니다. 다시 로그인하면 멈춘 일이 이어집니다.')}</div>}
      {!a.blockedAt && login?.loggedIn && expirySoon(login.expiresAt) !== null && <div className="ro-note acc-changed" role="status">{soonText(expirySoon(login.expiresAt)!)} · {t('그 전에 「다시 로그인」하면 일이 멈추지 않습니다')}</div>}
      {a.usage?.windows.length ? (
        <div className="stack-s">
          {a.usage.windows.map((w) => (
            <div key={w.key} className="row small acc-win">
              <span style={{ width: 72 }}>{w.label}</span>
              <span style={{ flex: 1, height: 6, borderRadius: 3, background: 'var(--line)', overflow: 'hidden' }}><span style={{ display: 'block', width: `${w.pct}%`, height: '100%', background: pctTone(w.pct) }} /></span>
              <span className="mono" style={{ width: 40, textAlign: 'right' }}>{Math.round(w.pct)}%</span>
              <span className="muted acc-reset">{w.resets_at ? t('{time} 초기화', { time: resetText(w.resets_at) }) : ''}</span>
            </div>
          ))}
        </div>
      ) : <div className="small muted">{a.usage?.error ? t('사용량을 읽지 못했습니다: {err}', { err: a.usage.error }) : login?.loggedIn ? t('플랜 사용량이 없습니다(API 키 로그인 등)') : t('로그인하면 사용량이 보입니다')}</div>}

      {codex && !remote && flow.phase !== 'waiting' && (
        <div className="au-code"><input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={t('또는 OpenAI API 키(sk-…)로 로그인')} aria-label={t('OpenAI API 키')} autoComplete="off" /><button className="btn" type="button" disabled={key.trim().length < 10} onClick={() => void sendKey()}>{t('API 키로 로그인')}</button></div>
      )}
      {!ro && flow.phase === 'waiting' && <LoginSteps a={a} base={base} remote={remote} reload={reload} />}
      {flow.phase === 'done' && <p className="au-ok small">{checking(a) ? t('로그인했습니다. 어느 계정인지 확인하는 중…') : t('로그인했습니다.')}</p>}
      {last?.changed && (flow.phase === 'done' || Date.now() - Date.parse(last.at) < 86_400_000) && <div className="ro-note acc-changed" role="alert">{tn('전과 다른 계정으로 로그인했습니다: {prev} → {now}. 의도한 것이 아니면 다시 로그인하세요.', { prev: <b>{last.prev_email}</b>, now: <b>{last.email}</b> })}</div>}
      {flow.phase === 'failed' && <p className="crit-t small">{t('로그인이 끝나지 않았습니다:')} {flow.error}</p>}
      {last && <div className="small muted">{t('마지막 로그인: {when} · {where}', { when: new Date(last.at).toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }), where: `${last.from === 'remote' ? t('원격') : t('맥')}${last.device ? ` (${last.device})` : ''}` })}</div>}
      {remote && <div className="small muted">{codex ? t('이름 바꾸기·지우기·API 키 로그인은 맥에서만 됩니다') : t('이름 바꾸기·지우기는 맥에서만 됩니다')}</div>}
      {a.usedBy.length > 0 && <div className="small muted">{t('쓰는 곳:')} {a.usedBy.join(', ')}</div>}
    </div>
  );
}

/**
 * 끌어서 순서 바꾸기(마우스·터치 모두: pointer 이벤트).
 * 버튼(▲▼)이 기본이고, 마우스는 줄 아무 데나 · 손가락은 손잡이만 끈다(줄을 끌면 화면이 굴러가야 하므로).
 * 줄을 잡으면 그 줄이 손가락·마우스를 그대로 따라 움직이고, 다른 줄은 비켜서 자리를 만든다. 놓으면 그 자리로 저장.
 * 키보드: 손잡이에 초점을 두고 ↑/↓ 로 한 칸씩.
 */
function OrderList({ title, ids: propIds, list, ro, onReorder, onLogin }: { onLogin: (id: string) => void; title: string; ids: string[]; list: AiAccountView[]; ro: boolean; onReorder: (next: string[]) => void }) {
  type Drag = { id: string; from: number; startY: number; dy: number; h: number; over: number };
  const [drag, setDrag] = useState<Drag | null>(null);
  // 놓은 직후 한 프레임은 움직임 효과를 끈다(새 순서로 다시 그릴 때 줄이 튀지 않게)
  const [settle, setSettle] = useState(false);
  // 놓자마자 새 순서로 보이게(저장이 끝날 때까지 기다리지 않음). 서버 순서가 바뀌어 오면 그걸 따른다
  const [local, setLocal] = useState<string[] | null>(null);
  useEffect(() => setLocal(null), [propIds.join()]);
  const ids = local ?? propIds;
  const commit = (next: string[]) => { if (next.join() !== ids.join()) { setLocal(next); onReorder(next); } };
  const moveTo = (from: number, to: number) => { const n = [...ids]; const [x] = n.splice(from, 1); n.splice(to, 0, x!); commit(n); };

  const start = (e: React.PointerEvent<HTMLLIElement>, id: string, k: number) => {
    if (ro || e.button > 0) return;
    if ((e.target as HTMLElement).closest('button, a, input, select')) return;
    if (e.pointerType !== 'mouse' && !(e.target as HTMLElement).closest('.sw-handle')) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const r = e.currentTarget.getBoundingClientRect();
    setDrag({ id, from: k, startY: e.clientY, dy: 0, h: r.height, over: k });
  };
  const move = (e: React.PointerEvent<HTMLLIElement>) => {
    if (!drag) return;
    const dy = e.clientY - drag.startY;
    const over = Math.max(0, Math.min(ids.length - 1, drag.from + Math.round(dy / drag.h)));
    setDrag({ ...drag, dy, over });
  };
  const end = () => {
    if (!drag) return;
    const { from, over } = drag;
    setSettle(true); setDrag(null);
    if (over !== from) moveTo(from, over);
    requestAnimationFrame(() => requestAnimationFrame(() => setSettle(false)));
  };

  /** 끄는 동안 각 줄의 위치: 끄는 줄은 포인터를 따라가고, 사이에 낀 줄은 한 칸 비켜선다 */
  const shift = (k: number): number => {
    if (!drag) return 0;
    if (k === drag.from) return drag.dy;
    if (drag.from < drag.over && k > drag.from && k <= drag.over) return -drag.h;
    if (drag.from > drag.over && k >= drag.over && k < drag.from) return drag.h;
    return 0;
  };

  return (
    <div className="sw-group">
      <div className="sw-group-h">{title}</div>
      <ol className={`sw-list${drag ? ' dragging' : ''}${settle ? ' settle' : ''}`}>
        {ids.map((id, k) => {
          const a = list.find((x) => x.id === id)!;
          const pct = a.peakPct;
          const me = drag?.id === id;
          const num = drag ? (me ? drag.over : k - (shift(k) < 0 ? 1 : shift(k) > 0 ? -1 : 0)) : k;
          return (
            <li key={id} className={`sw-item${me ? ' is-drag' : ''}${a.usage?.login?.loggedIn === false ? ' need' : ''}${ro ? '' : ' grab'}`}
              style={{ transform: `translateY(${shift(k)}px)${me ? ' scale(1.02)' : ''}`, transition: me ? 'none' : undefined, zIndex: me ? 2 : undefined }}
              onPointerDown={(e) => start(e, id, k)} onPointerMove={move} onPointerUp={end} onPointerCancel={() => setDrag(null)}>
              {!ro && (
                <span className="sw-handle" role="button" tabIndex={0} aria-label={t('끌어서 순서 바꾸기')} title={t('끌어서 순서 바꾸기')}
                  onKeyDown={(e) => { if (e.key === 'ArrowUp' && k > 0) { e.preventDefault(); moveTo(k, k - 1); } if (e.key === 'ArrowDown' && k < ids.length - 1) { e.preventDefault(); moveTo(k, k + 1); } }}>⠿</span>
              )}
              <span className="sw-num">{num + 1}</span>
              <span className="sw-name">
                <b>{a.name}</b>
                <span className="small muted">{a.usage?.login?.loggedIn ? (pct === null ? t('사용량 모름') : t('{pct}% 사용', { pct: Math.round(pct) })) : t('로그인 필요')}</span>
                {pct !== null && <span className="sw-bar" aria-hidden><span style={{ width: `${Math.min(100, pct)}%`, background: pctTone(pct) }} /></span>}
              </span>
              {!ro && <span className="sw-move">
                {a.usage?.login?.loggedIn === false && <button type="button" className="btn" onClick={() => onLogin(id)}>{t('로그인')}</button>}
                {ids.length > 1 && <>
                  <button type="button" className="icon-btn" disabled={k === 0} aria-label={t('{name} 위로', { name: a.name })} onClick={() => moveTo(k, k - 1)}>▲</button>
                  <button type="button" className="icon-btn" disabled={k === ids.length - 1} aria-label={t('{name} 아래로', { name: a.name })} onClick={() => moveTo(k, k + 1)}>▼</button>
                </>}
              </span>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const nameOf = (list: AiAccountView[], id: string) => list.find((a) => a.id === id)?.name ?? id;

/** 기본·총괄 계정과 사용량 기준 전환이 어떻게 맞물리는지 · 지금 실제로 쓰는 계정 */
function HowItWorks({ snap, list, sw, hiddenDefault }: { snap: StateSnapshot; list: AiAccountView[]; sw: AccountSwitchView; hiddenDefault: boolean }) {
  const cfg = snap.settings.accountSwitch;
  const claude = list.filter((a) => a.provider === 'claude');
  const base = claude.find((a) => a.isDefault) ?? claude[0];
  const po = list.find((a) => a.id === snap.settings.poAccount && a.provider === 'claude') ?? base;
  const order = [...cfg.order.filter((id) => claude.some((a) => a.id === id)), ...claude.map((a) => a.id).filter((id) => !cfg.order.includes(id))];
  const nextOf = (id: string | undefined) => order.find((x) => x !== id);
  const now = (id: string | undefined) => { const o = sw.overrides.find((x) => x.from === id); return o ? nameOf(list, o.to) : null; };
  const row = (who: string, a: AiAccountView | undefined) => {
    if (!a) return null;
    const lent = now(a.id);
    return (
      <li key={who}>{tn('{who}: 평소 {name}', { who: <b>{who}</b>, name: <b>{a.name}</b> })}{lent ? <> → {tn('지금 {lent} 을(를) 빌려 쓰는 중(사용량 기준 넘음)', { lent: <b className="acc-lent">{lent}</b> })}</> : <> · {t('지금도 이 계정')}{a.peakPct !== null ? `(${Math.round(a.peakPct)}%)` : ''}</>}</li>
    );
  };
  const nx = base ? nextOf(base.id) : undefined;
  return (
    <div className="panel stack-s acc-how">
      <div className="acc-how-now">
        <div className="acc-how-h">{t('지금 상태')}</div>
        <ul>{row(t('기본 계정'), base)}{row(t('총괄'), po)}</ul>
      </div>
      <details className="acc-more"><summary>{t('계정은 이렇게 쓰입니다')}</summary><div className="stack-s">
      <ol className="acc-how-steps">
        <li><b>{t('평소 계정')}</b> — {t('역할·총괄은 아래에서 고른 계정(안 고르면 기본 계정)을 씁니다. 템플릿의 역할마다 따로 고를 수도 있습니다.')}</li>
        <li><b>{t('사용량 기준 전환')}</b> — {cfg.mode === 'off'
          ? tn('지금은 {b} 사용량이 차도 평소 계정을 그대로 씁니다.', { b: <b>{t('꺼져 있어')}</b> })
          : tn('평소 계정의 사용량이 {pct}를 넘으면, 설정은 그대로 둔 채 그 계정을 쓰던 곳만 「바꿀 순서」의 다음 계정을 {how} 빌려 씁니다{ex}.', {
            pct: <b>{cfg.thresholdPct}%</b>,
            how: cfg.mode === 'auto' ? <b>{t('자동으로')}</b> : tn('알림을 받고 {b}', { b: <b>{t('「전환」을 눌렀을 때')}</b> }),
            ex: base && nx ? ` ${t('(예: {a} {pct}% 초과 → {b})', { a: base.name, pct: cfg.thresholdPct, b: nameOf(list, nx) })}` : null,
          })}</li>
        <li><b>{t('되돌아오기')}</b> — {t('한도가 초기화돼 평소 계정이 기준 아래로 내려오면 저절로 평소 계정으로 돌아옵니다. 계정이 바뀌어도 하던 대화는 그대로 이어집니다.')}</li>
      </ol>
      {hiddenDefault && <div className="small muted">{t('「이 맥 기본 계정」(~/.claude, 터미널 Claude Code 와 같은 로그인)은 내 Claude 계정이 있어 숨겼습니다. 터미널에서 계정을 바꿔도 팀 계정은 바뀌지 않습니다. 추가한 Claude 계정이 모두 로그아웃되면 다시 보입니다.')}</div>}
      <div className="small muted">{t('Codex 계정은 PM 이 일을 맡기는 「독립 세션」 팀원만 쓰며, 전환도 Codex 계정끼리만 합니다.')}</div>
      </div></details>
    </div>
  );
}

/** 사용량 기준 전환: 끄기 · 알림 후 한 번 눌러 전환 · 자동 + 기준 % + 바꿀 순서 + 지금 돌려쓰는 것 */
function SwitchPanel({ snap, ro, list, sw, reload, onLogin }: { onLogin: (id: string) => void; snap: StateSnapshot; ro: boolean; list: AiAccountView[]; sw: AccountSwitchView; reload: () => Promise<unknown> }) {
  const cfg = snap.settings.accountSwitch;
  const save = (patch: Partial<typeof cfg>, ok: string) => act(async () => { await api('/api/settings', 'PUT', { accountSwitch: patch }); await refreshState(); await reload(); }, ok);
  const order = [...cfg.order.filter((id) => list.some((a) => a.id === id)), ...list.map((a) => a.id).filter((id) => !cfg.order.includes(id))];
  /** 한 종류(group)의 새 순서를 전체 순서에 반영 — 그 종류가 있던 자리에 새 순서대로 채운다 */
  const reorder = (group: string[], next: string[]) => {
    if (group.join() === next.join()) return;
    let k = 0;
    const o = order.map((id) => (group.includes(id) ? next[k++]! : id));
    void save({ order: o }, t('순서를 바꿨습니다'));
  };
  const switchNow = (from: string, to?: string) => act(async () => { await api('/api/accounts/switch', 'POST', { from, to }); await reload(); }, t('바꿔 씁니다'));
  const revert = (from: string) => act(async () => { await api('/api/accounts/revert', 'POST', { from }); await reload(); }, t('원래 계정으로 돌렸습니다'));
  return (
    <div className="panel stack-s">
      <div className="set-row">
        <label htmlFor="acc-sw">{t('사용량 기준 전환')}<small>{t('계정 사용량이 기준을 넘는 동안만 다음 계정을 쓰고, 초기화되면 돌아옵니다')}</small></label>
        <span className="set-v row">
          <select id="acc-sw" disabled={ro} value={cfg.mode} onChange={(e) => void save({ mode: e.target.value as typeof cfg.mode }, t('전환 방식을 바꿨습니다'))}>
            <option value="off">{t('끄기')}</option>
            <option value="ask">{t('알림 후 한 번 눌러 전환')}</option>
            <option value="auto">{t('자동 전환')}</option>
          </select>
          <input type="number" min={10} max={100} step={5} disabled={ro || cfg.mode === 'off'} defaultValue={cfg.thresholdPct} key={cfg.thresholdPct} aria-label={t('기준 %')} style={{ width: 64 }}
            onBlur={(e) => { const v = Math.max(10, Math.min(100, Math.round(Number(e.target.value)))); if (v !== cfg.thresholdPct) void save({ thresholdPct: v }, t('기준을 {v}% 로 바꿨습니다', { v })); }} />
          <span className="small muted">{t('% 이상')}</span>
        </span>
      </div>
      <More>{t('위에서 고른 계정(기본·총괄·역할별 계정)은 그대로 두고, 그 계정의 사용량(5시간·주간 중 큰 값)이 기준을 넘는 동안만 같은 종류(Claude끼리·Codex끼리)의 다음 계정으로 바꿔 씁니다. 한도가 초기화돼 기준 아래로 내려오면 원래 계정으로 돌아옵니다. 바꿔 쓰는 중이면 아래에 「돌려쓰는 중」으로 보입니다')} {t('계정을 바꿔도 그 팀원은 하던 대화를 그대로 이어 갑니다(대화 기록 파일을 새 계정 쪽으로 옮겨 씀). 기록 파일을 찾지 못할 때만 요약을 넘겨받아 새 대화로 시작합니다.')}</More>
      {cfg.mode !== 'off' && list.length > 1 && (
        <div className="sw-order">
          <div className="sw-order-h"><b>{t('바꿀 순서')}</b> <span className="small muted">{t('위에서부터 로그인돼 있고 기준 아래인 계정을 씁니다 · ▲▼ 나 손잡이로 순서를 바꿉니다')}</span></div>
          <div className="sw-groups">
            {(['claude', 'codex'] as const).map((kind) => {
              const ids = order.filter((id) => list.find((a) => a.id === id)?.provider === kind);
              if (ids.length < 1) return null;
              return <OrderList key={kind} title={kind === 'claude' ? 'Claude' : 'Codex'} ids={ids} list={list} ro={ro} onLogin={onLogin} onReorder={(next) => reorder(ids, next)} />;
            })}
          </div>
        </div>
      )}
      {[...new Set(sw.overrides.map((o) => o.to))].map((to) => {
        const os = sw.overrides.filter((o) => o.to === to);
        return (
          <details key={to} className="acc-more sw-lent" open={os.length === 1}>
            <summary><span className="chip">{t('돌려쓰는 중')}</span> {tn('{from} 대신 {to}', { from: <b>{os.map((o) => nameOf(list, o.from)).join(' · ')}</b>, to: <b>{nameOf(list, to)}</b> })}</summary>
            <ul>{os.map((o) => {
              const from = list.find((a) => a.id === o.from);
              return (
                <li key={o.from} className="small">
                  <span><b>{nameOf(list, o.from)}</b> · {o.auto ? t('자동') : t('직접')} · {t('{when}부터', { when: new Date(o.at).toLocaleString(locale(), { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) })}
                    {from?.usage?.login?.loggedIn === false && <span className="muted"> · {t('로그인이 풀려 사용량을 몰라 계속 대신 씁니다. 로그인하면 저절로 풀립니다')}</span>}
                    {from && !from.usedBy.length && <span className="muted"> · {t('지금 이 계정을 고른 곳은 없습니다')}</span>}</span>
                  {!ro && <button className="btn" type="button" onClick={() => void revert(o.from)}>{t('원래대로')}</button>}
                </li>
              );
            })}</ul>
          </details>
        );
      })}
      {sw.suggestions.map((g) => (
        <div key={g.from} className="row small" style={{ gap: 8, alignItems: 'center' }}>
          <span className="chip" style={{ color: 'var(--warn)' }}>{t('전환 권함')}</span>
          <span>{g.login ? t('{from} 로그인이 풀림 → {to} 으로 바꿔 쓸 수 있습니다', { from: nameOf(list, g.from), to: nameOf(list, g.to) }) : tn('{name} 사용량 {pct}%', { name: <b>{nameOf(list, g.from)}</b>, pct: Math.round(g.pct) })}</span>
          <button className="btn primary" type="button" onClick={() => void switchNow(g.from, g.to)}>{t('{name} 으로 전환', { name: nameOf(list, g.to) })}</button>
        </div>
      ))}
      {cfg.mode !== 'off' && list.length < 2 && <div className="small muted">{t('바꿔 쓸 계정이 없습니다. 「+ 계정 추가」 탭에서 계정을 하나 더 추가하세요.')}</div>}
    </div>
  );
}
