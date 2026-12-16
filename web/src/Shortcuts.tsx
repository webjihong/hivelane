/**
 * 단축키 화면들: 앱 전역 처리(ShortcutHost) · 도움말 창(⌘/ 또는 ?) · 설정 › 단축키(목록·검색·바꾸기·겹침 경고·기본값).
 */
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { StateSnapshot } from '../../shared/types.ts';
import { isActiveTask, isStandingCh } from './chan.ts';
import { t } from './i18n.ts';
import { switchOrg } from './store.ts';
import { act, api, go, route, toast, useBox } from './store.ts';
import { lastTerminalHash } from './Terminals.tsx';
import { sendTo } from './termTools.tsx';
import { Section } from './ui.tsx';
import { redirectTyping } from './typeToInput.ts';
import { closeFloat, floatTerm, isFloating } from './termFloat.ts';
import { canPop, desktop } from './desktop.ts';
import { resetRunSize, runPrefs, runScriptPanel, runSnippetPanel, setRunPrefs, toggleRecent } from './RunPanel.tsx';
import { allDefs, comboOf, conflictOf, DEFAULTS, dispatchKey, dynamicDefs, keysOf, onShortcut, overrides, prettyKey, resetKeys, setKeys, type ShortcutDef, type ShortcutGroup } from './shortcuts.ts';

const GROUP_LABEL: Record<ShortcutGroup, string> = { general: '일반', ai: 'AI(총괄·팀·조직)', terminal: '터미널', snippet: '명령 조각', script: '스크립트' };
const label = (d: ShortcutDef) => (d.id.startsWith('org.') ? t('조직 {n}로 전환', { n: d.id.slice(4) }) : d.group === 'snippet' || d.group === 'script' ? d.label : t(d.label));

/** 앱에 한 번: 전역 키 처리 + 화면 이동 동작 + 명령 조각·스크립트 항목 */
export function ShortcutHost({ full, snap }: { full: StateSnapshot; snap: StateSnapshot }) {
  const [help, setHelp] = useState(false);
  const r = useBox(route);
  // 전역 키: 단축키 → 아니면 AI 탭에서 글자를 대화 입력창으로(터미널 화면 제외)
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (dispatchKey(e)) return; const rr = route.get(); redirectTyping(e, rr.name === 'po' || rr.name === 'team'); };
    addEventListener('keydown', h, true);
    return () => removeEventListener('keydown', h, true);
  }, []);

  // 명령 조각·스크립트: 항목마다 키를 정할 수 있게(기본 없음)
  const snippets = full.terminals?.snippets ?? [];
  const scripts = full.scripts ?? [];
  const dynKey = snippets.map((s) => `${s.id}:${s.name}`).join('|') + '#' + scripts.map((s) => `${s.id}:${s.name}`).join('|');
  useEffect(() => {
    dynamicDefs.set([
      ...snippets.map((s) => ({ id: `snippet:${s.id}`, group: 'snippet' as const, label: s.name, keys: [] })),
      ...scripts.map((s) => ({ id: `script:${s.id}`, group: 'script' as const, label: `${s.name}${s.project_name ? ` · ${s.project_name}` : ''}`, keys: [] })),
    ]);
  }, [dynKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const orgs = full.orgs ?? [];
    const teamIds = [...snap.teams.filter(isStandingCh), ...snap.teams.filter(isActiveTask)].map((x) => x.id);
    const stepTeam = (d: number) => {
      const cur = r.name === 'team' ? teamIds.indexOf(r.id) : -1;
      const next = teamIds[(cur + d + teamIds.length) % Math.max(1, teamIds.length)];
      if (next) go(`#team-${next}`);
    };
    const offs = [
      onShortcut('help', () => setHelp((v) => !v)),
      onShortcut('nav.now', () => go('#now')),
      onShortcut('nav.lead', () => go('#po')),
      onShortcut('nav.settings', () => go('#settings')),
      onShortcut('nav.switch', () => go(r.name === 'terminal' ? '#now' : lastTerminalHash())),
      onShortcut('team.next', () => stepTeam(1)),
      onShortcut('team.prev', () => stepTeam(-1)),
      ...orgs.slice(0, 9).map((o, i) => onShortcut(`org.${i + 1}`, () => { if (orgs.length > 1) switchOrg(o.id); })),
      // 명령 조각·스크립트: 지금 보는 화면 위 실행 패널에서(「터미널에서 실행」 설정인 조각은 지금 터미널에 입력)
      ...snippets.map((s) => onShortcut(`snippet:${s.id}`, () => {
        if (/\{[\w가-힣.-]+\}/.test(s.command)) { toast(t('「{name}」 은 채울 값이 있어 명령 조각 창에서 실행하세요', { name: s.name }), 'info'); return; }
        if (s.runIn === 'terminal' && r.name === 'terminal' && r.id) { void sendTo(r.id, s.command + (s.run ? '\r' : '')).then(() => toast(s.run ? t('「{name}」 실행', { name: s.name }) : t('「{name}」 입력 — Enter 로 실행', { name: s.name }), 'good')); return; }
        void runSnippetPanel(s.id, s.name);
      })),
      ...scripts.map((s) => onShortcut(`script:${s.id}`, () => {
        if (s.confirm && !confirm(t('「{name}」 스크립트를 실행할까요?', { name: s.name }))) return;
        void runScriptPanel(s.id, s.name);
      })),
      onShortcut('runs.recent', () => toggleRecent()),
      // 터미널 띄우기/다시 붙이기: 터미널 화면이면 지금 터미널, 아니면 포커스가 있는 떠 있는 창을 다시 붙임
      onShortcut('term.float', () => {
        const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('.tf-win')?.dataset.term;
        if (focused) { closeFloat(focused); go(`#terminal/${focused}`); return; }
        if (r.name === 'terminal' && r.id) { if (isFloating(r.id)) closeFloat(r.id); else floatTerm(r.id); return; }
        toast(t('터미널 화면이나 떠 있는 터미널에서 쓰는 단축키입니다'), 'info');
      }),
    ];
    return () => offs.forEach((f) => f());
  }, [r, full.orgs, snap.teams, dynKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return help ? <HelpModal orgCount={(full.orgs ?? []).length} onClose={() => setHelp(false)} /> : null;
}

/** 단축키 도움말 창 */
function HelpModal({ onClose, orgCount }: { onClose: () => void; orgCount: number }) {
  useBox(overrides);
  useBox(dynamicDefs);
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, [onClose]);
  // 조직 전환은 있는 조직 수만큼만(하나뿐이면 안 보임)
  const defs = allDefs().filter((d) => keysOf(d.id).length && !(d.id.startsWith('org.') && (orgCount < 2 || Number(d.id.slice(4)) > orgCount)));
  const groups = (Object.keys(GROUP_LABEL) as ShortcutGroup[]).map((g) => [g, defs.filter((d) => d.group === g)] as const).filter(([, l]) => l.length);
  return createPortal(
    <>
      <div className="scrim" onClick={onClose} />
      <div className="modal kb-help" role="dialog" aria-label={t('단축키')}>
        <div className="drawer-h"><h2>{t('단축키')}</h2><span className="muted small">{t('바꾸기: 설정 › 단축키')}</span><button className="btn" type="button" onClick={onClose}>{t('닫기')}</button></div>
        <div className="modal-b kb-cols">
          {groups.map(([g, l]) => (
            <div key={g}><h3>{t(GROUP_LABEL[g])}</h3>{l.map((d) => <div key={d.id} className="kb-row"><span>{label(d)}</span><span>{keysOf(d.id).map((k) => <kbd key={k}>{prettyKey(k)}</kbd>)}</span></div>)}</div>
          ))}
          <div><h3>{t('입력')}</h3>
            <div className="kb-row"><span>{t('AI 화면에서 아무 글자 → 입력창으로')}</span><span /></div>
            <div className="kb-row"><span>{t('입력칸·터미널에서는 ⌘ 조합만 단축키로 동작(Ctrl 조합은 터미널 몫)')}</span><span /></div>
            <div className="kb-row"><span>{t('이 도움말')}</span><span><kbd>?</kbd></span></div>
          </div>
        </div>
      </div>
    </>,
    document.body,
  );
}

/** 설정 › 단축키 */
export function ShortcutSettings({ ro }: { ro: boolean }) {
  useBox(overrides);
  const dyn = useBox(dynamicDefs);
  const [q, setQ] = useState('');
  const [capture, setCapture] = useState<string | null>(null);
  const defs = useMemo(() => [...DEFAULTS, ...dyn], [dyn]);
  useEffect(() => {
    if (!capture) return;
    const h = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { setCapture(null); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') { setKeys(capture, [], defs); setCapture(null); toast(t('단축키를 껐습니다'), 'info'); return; }
      const c = comboOf(e);
      if (!c) return; // 수정 키만 누름 → 계속 기다림
      if (!c.includes('Mod') && !c.includes('Ctrl') && !c.includes('Alt') && !/^F\d+$/.test(c.split('+').pop() ?? '')) { toast(t('⌘·⌥·⌃ 중 하나와 함께 누르세요(글자만 누르면 입력과 겹칩니다)'), 'info'); return; }
      const other = conflictOf(c, capture, defs);
      const freed = setKeys(capture, [c], defs);
      setCapture(null);
      toast(other && freed.length ? t('{key} 로 바꿨습니다 · 「{other}」 에서는 뺐습니다', { key: prettyKey(c), other: label(other) }) : t('{key} 로 바꿨습니다', { key: prettyKey(c) }), other ? 'info' : 'good');
    };
    addEventListener('keydown', h, true);
    return () => removeEventListener('keydown', h, true);
  }, [capture, defs]);
  const shown = defs.filter((d) => !q || `${label(d)} ${keysOf(d.id, defs).map(prettyKey).join(' ')}`.toLowerCase().includes(q.toLowerCase()));
  const groups = (Object.keys(GROUP_LABEL) as ShortcutGroup[]).map((g) => [g, shown.filter((d) => d.group === g)] as const).filter(([, l]) => l.length);
  const changed = (d: ShortcutDef) => Array.isArray(overrides.get()[d.id]);
  return (
    <Section title={t('단축키')} sub={t('이 맥(기기)에만 저장 · ⌘/ 또는 ? 로 도움말 · 휴대폰은 해당 없음')}>
      <div className="panel stack-s">
        <div className="row" style={{ gap: 8 }}>
          <input className="txt grow" value={q} placeholder={t('동작·키 검색')} onChange={(e) => setQ(e.target.value)} aria-label={t('단축키 검색')} />
          {!ro && <button className="btn" type="button" onClick={() => { if (confirm(t('모든 단축키를 기본값으로 되돌릴까요?'))) { resetKeys(); toast(t('기본값으로 되돌렸습니다'), 'good'); } }}>{t('모두 기본값')}</button>}
        </div>
        {groups.map(([g, l]) => (
          <div key={g} className="kb-group">
            <h3>{t(GROUP_LABEL[g])}{(g === 'snippet' || g === 'script') && <small className="muted"> · {t('항목마다 키를 정할 수 있습니다(기본 없음)')}</small>}</h3>
            {l.map((d) => {
              const keys = keysOf(d.id, defs);
              const dup = keys.map((k) => conflictOf(k, d.id, defs)).find(Boolean);
              return (
                <div key={d.id} className={`kb-set${capture === d.id ? ' cap' : ''}`}>
                  <span className="kb-l">{label(d)}</span>
                  <span className="kb-k">{capture === d.id ? <span className="muted">{t('새 키를 누르세요 · Esc 취소 · ⌫ 끄기')}</span> : keys.length ? keys.map((k) => <kbd key={k}>{prettyKey(k)}</kbd>) : <span className="muted">{t('없음')}</span>}</span>
                  {dup && <span className="kb-warn small">⚠ {t('「{other}」 와 겹침', { other: label(dup) })}</span>}
                  {!ro && <span className="kb-a">
                    <button className="link-btn" type="button" onClick={() => setCapture(capture === d.id ? null : d.id)}>{capture === d.id ? t('취소') : t('바꾸기')}</button>
                    {changed(d) && <button className="link-btn" type="button" onClick={() => resetKeys(d.id)}>{t('기본값')}</button>}
                  </span>}
                </div>
              );
            })}
          </div>
        ))}
        <RunPanelPrefs ro={ro} />
      </div>
    </Section>
  );
}

/** 실행 패널 설정(이 기기) */
function RunPanelPrefs({ ro }: { ro: boolean }) {
  const p = useBox(runPrefs);
  return (
    <div className="kb-group">
      <h3>{t('실행 패널')}</h3>
      <div className="small muted">{t('명령 조각·스크립트를 단축키로 실행하면 지금 화면 오른쪽 아래(휴대폰은 아래 시트)에 실행 과정과 결과가 뜹니다 · 「최근 실행」은 ⇧⌘R')}</div>
      <label className="row small" style={{ gap: 6 }}>{t('성공하면 이 초 뒤 칩으로 접기(0 = 안 접음)')} <input type="number" min={0} max={600} value={p.collapseSec} disabled={ro} style={{ width: 70 }} onChange={(e) => setRunPrefs({ collapseSec: Math.max(0, Math.min(600, Math.round(Number(e.target.value) || 0))) })} /></label>
      <div className="row small" style={{ gap: 8 }}>{t('카드 크기: {size}', { size: p.width || p.height ? `${p.width ? `${p.width}px` : t('기본 너비')} × ${p.height ? `${p.height}px` : t('내용 높이')}` : t('기본(화면 폭 48%)') })} <span className="muted">{t('카드 머리를 끌어 옮기고, 네 변·네 모서리를 끌어 크기를 바꿈')}</span>{!ro && (p.width || p.height || p.right != null || p.bottom != null) && <button className="btn" type="button" onClick={() => { resetRunSize(); toast(t('실행 패널 위치·크기를 기본으로 되돌렸습니다'), 'good'); }}>{t('위치·크기 초기화')}</button>}</div>
      {canPop && <PopPrefs ro={ro} />}
      <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={p.fromList} disabled={ro} onChange={(e) => setRunPrefs({ fromList: e.target.checked })} />{t('터미널의 명령 조각 목록에서 「바로 실행」 조각을 눌러도 실행 패널에서(끄면 지금 터미널에 입력)')}</label>
    </div>
  );
}

/** 맥 앱: 떠 있는 창(독립 OS 창) 설정 */
function PopPrefs({ ro }: { ro: boolean }) {
  const p = useBox(runPrefs);
  const [reopen, setReopen] = useState<boolean | null>(null);
  useEffect(() => { void desktop?.popState().then((s) => setReopen(s.reopen)); }, []);
  return (
    <>
      <div className="small muted">{t('맥 앱에서는 터미널 띄우기·실행 패널이 독립 창으로 열립니다(바탕화면·다른 모니터로 옮길 수 있고 창마다 위치·크기를 기억). 기본은 Hivelane 위에, 📌 로 모든 앱 위에 항상. 브라우저에서는 앱 안 떠 있는 창으로 열립니다.')}</div>
      <label className="row small" style={{ gap: 6 }}>{t('실행 패널 창: 성공하면')}
        <select value={p.popDone ?? 'shrink'} disabled={ro} onChange={(e) => setRunPrefs({ popDone: e.target.value as 'shrink' | 'close' | 'keep' })}>
          <option value="shrink">{t('작게 접기')}</option><option value="close">{t('그 탭 닫기')}</option><option value="keep">{t('그대로 두기')}</option>
        </select></label>
      {reopen !== null && <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={reopen} disabled={ro} onChange={(e) => void desktop?.popReopen(e.target.checked).then(setReopen)} />{t('앱을 다시 켤 때 떠 있던 터미널 창을 같은 자리에 다시 열기')}</label>}
    </>
  );
}
