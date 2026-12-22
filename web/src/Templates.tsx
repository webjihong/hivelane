import { MEMBER_LIMIT_DEFAULT, MEMBER_LIMIT_MAX } from '../../shared/roles.ts';
import { MODEL_LABEL } from './art.ts';
import { ACCESS_LABEL, useConnectedServices } from './Connections.tsx';
import type { McpAccess } from '../../shared/types.ts';
import { useState } from 'react';
import { isSolo, SOLO_TOOLS_LABEL, TOOL_PRESET_LABEL, type Model, type RoleDef, type RunMode, type StateSnapshot, type TeamTemplate, type TemplateRole, type ToolPreset } from '../../shared/types.ts';
import { act, api, refreshState } from './store.ts';
import { ConfirmButton, Section } from './ui.tsx';
import { useAccountList } from './Accounts.tsx';
import { t } from './i18n.ts';

const PRESETS = Object.keys(TOOL_PRESET_LABEL) as ToolPreset[];
const KEY_RE = /^[a-z0-9_-]+$/;

function slug(s: string): string {
  const a = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return a || 'custom';
}
function makeId(name: string, existing: string[]): string {
  const base = `tpl-${slug(name)}`;
  if (!existing.includes(base)) return base;
  for (let i = 2; ; i++) if (!existing.includes(`${base}-${i}`)) return `${base}-${i}`;
}
function uniqueKey(roles: TemplateRole[], base: string): string {
  if (!roles.some((r) => r.key === base)) return base;
  for (let i = 2; ; i++) if (!roles.some((r) => r.key === `${base}${i}`)) return `${base}${i}`;
}

function TemplateEditor({ tpl, readOnly, isNew, existing = [], onDone }: { tpl: TeamTemplate; readOnly: boolean; isNew?: boolean; existing?: string[]; onDone?: () => void }) {
  const [d, setD] = useState<TeamTemplate>(() => structuredClone(tpl));
  const [openPrompt, setOpenPrompt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const id = isNew ? makeId(d.name, existing) : d.id;
  const dirty = isNew || JSON.stringify(d) !== JSON.stringify(tpl);
  const sessions = d.roles.filter((r) => r.mode === 'session' || r.key === 'pm').length;
  const solo = isSolo(d.roles);
  const accounts = useAccountList();
  const services = useConnectedServices();

  const setRole = (i: number, patch: Partial<TemplateRole>) => setD((cur) => ({ ...cur, roles: cur.roles.map((r, j) => (j === i ? { ...r, ...patch } : r)) }));
  const keyErr = d.roles.map((r, i) => !KEY_RE.test(r.key) ? t('소문자·숫자·-·_ 만') : d.roles.findIndex((x) => x.key === r.key) !== i ? t('중복') : r.key.length > 20 ? t('20자 이하') : '');
  const invalid = !d.name.trim() || keyErr.some(Boolean) || d.roles.some((r) => !r.name.trim());

  const save = async () => {
    setSaving(true);
    const roles = d.roles.map((r) => {
      const conns = Object.fromEntries(Object.entries(r.connections ?? {}).filter(([, v]) => v));
      const base: TemplateRole = { key: r.key, name: r.name.trim(), model: r.model, mode: r.key === 'pm' ? 'session' : r.mode, tools: r.tools, ...(r.account ? { account: r.account } : {}), ...(Object.keys(conns).length ? { connections: conns } : {}) };
      return r.prompt?.trim() ? { ...base, prompt: r.prompt } : base;
    });
    const r = await act(() => api(`/api/templates/${encodeURIComponent(id)}`, 'PUT', { name: d.name.trim(), description: d.description, roles }), t('템플릿을 저장했습니다'));
    setSaving(false);
    if (r !== undefined) { await refreshState(); onDone?.(); }
  };
  const del = async () => {
    const r = await act(() => api(`/api/templates/${encodeURIComponent(d.id)}`, 'DELETE'), t('템플릿을 지웠습니다'));
    if (r !== undefined) await refreshState();
  };

  return (
    <div className="panel">
      <div className="tpl-h">
        {readOnly ? <div><b>{d.name}</b> <span className="muted small">{d.description}</span></div> : (
          <div className="tpl-name">
            <input className="txt" value={d.name} maxLength={40} onChange={(e) => setD({ ...d, name: e.target.value })} aria-label={t('템플릿 이름')} placeholder={t('템플릿 이름')} />
            <input className="txt grow" value={d.description} maxLength={200} onChange={(e) => setD({ ...d, description: e.target.value })} aria-label={t('설명')} placeholder={t('설명')} />
          </div>
        )}
        <span className="chip">{t('세션 {n}개 · 약 {gb}GB', { n: sessions, gb: (0.5 * sessions).toFixed(1) })}</span>
      </div>
      <div className="muted small mono">{id}{d.builtin ? ` · ${t('기본 제공')}` : ''}</div>
      <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>{t('키')}</th><th>{t('역할')}</th><th>{t('모델')}</th><th title={t('이 역할이 쓸 AI 계정(설정 › AI 계정)')}>{t('계정')}</th><th>{t('실행 방식')}</th><th>{t('허용 도구')}</th><th /></tr></thead>
        <tbody>
          {d.roles.map((r, i) => {
            const pm = r.key === 'pm';
            return [
              <tr key={`${i}-row`}>
                <td>{readOnly || pm ? <span className="mono">{r.key}</span> : <><input className="txt key" value={r.key} maxLength={20} onChange={(e) => setRole(i, { key: e.target.value.toLowerCase() })} aria-label={t('역할 키')} />{keyErr[i] && <small className="crit-t"> {keyErr[i]}</small>}</>}</td>
                <td>{readOnly ? <b>{r.name}</b> : <input className="txt short" value={r.name} maxLength={20} onChange={(e) => setRole(i, { name: e.target.value })} aria-label={t('역할 이름')} />}</td>
                <td><select disabled={readOnly} value={r.model} onChange={(e) => setRole(i, { model: e.target.value as Model })} aria-label={t('{name} 모델', { name: r.name })}>
                  <option value="opus">Opus</option><option value="sonnet">Sonnet</option><option value="haiku">Haiku</option>
                </select></td>
                <td>{!pm && r.mode === 'subagent' ? <span className="muted small" title={t('Agent 도구로 부르는 팀원은 PM 과 같은 계정을 씁니다')}>{t('PM 계정')}</span> : (
                  <select disabled={readOnly} value={r.account ?? ''} onChange={(e) => setRole(i, { account: e.target.value || null })} aria-label={t('{name} 계정', { name: r.name })}>
                    <option value="">{t('기본 계정')}</option>
                    {/* Codex 는 PM 이 맡기는 독립 세션 팀원만(PM 은 Claude 도구로 팀을 움직여야 해서) */}
                    {accounts.filter((a) => !pm || a.provider === 'claude').map((a) => <option key={a.id} value={a.id}>{a.provider === 'codex' ? `${a.name} (Codex)` : a.name}</option>)}
                    {r.account && !accounts.some((a) => a.id === r.account && (!pm || a.provider === 'claude')) && <option value={r.account}>{t('(쓸 수 없는 계정 → 기본)')}</option>}
                  </select>
                )}</td>
                <td>{pm ? <span className="muted small">{t('독립 세션 (고정)')}</span> : (
                  <select disabled={readOnly} value={r.mode} onChange={(e) => setRole(i, { mode: e.target.value as RunMode })} aria-label={t('{name} 실행 방식', { name: r.name })}>
                    <option value="session">{t('독립 세션')}</option><option value="subagent">{t('서브에이전트')}</option>
                  </select>
                )}</td>
                <td>{pm && solo ? <span className="small" title={t('역할이 하나면 1인 팀으로 동작')}>{t(SOLO_TOOLS_LABEL)}</span> : (
                  <select disabled={readOnly || pm} value={r.tools} onChange={(e) => setRole(i, { tools: e.target.value as ToolPreset })} aria-label={t('{name} 허용 도구', { name: r.name })} title={t(TOOL_PRESET_LABEL[r.tools])}>
                    {PRESETS.map((p) => <option key={p} value={p}>{t(TOOL_PRESET_LABEL[p])}</option>)}
                  </select>
                )}</td>
                <td className="nowrap">
                  <button className="btn" type="button" onClick={() => setOpenPrompt(openPrompt === `${i}` ? null : `${i}`)}>{r.prompt ? t('프롬프트 ✎') : t('프롬프트')}</button>
                  {!readOnly && !pm && <button className="btn" type="button" onClick={() => setD({ ...d, roles: d.roles.filter((_, j) => j !== i) })}>{t('빼기')}</button>}
                </td>
              </tr>,
              openPrompt === `${i}` ? (
                <tr key={`${i}-prompt`}><td colSpan={7}>
                  {services.length > 0 && (
                    <div className="tpl-conns">
                      <span className="small muted" title={t('외부 연결(설정 › 연결)마다 이 역할이 할 수 있는 것 · 쓰기도 승인 규칙을 거침')}>{t('외부 연결 권한')}</span>
                      {services.map((sv) => {
                        const def = pm ? (solo ? 'write' : 'read') : 'none';
                        const v = r.connections?.[sv.service] ?? '';
                        return (
                          <label key={sv.service} className="small">{sv.name}{' '}
                            <select disabled={readOnly} value={v} onChange={(e) => { const next = { ...(r.connections ?? {}) }; if (e.target.value) next[sv.service] = e.target.value as McpAccess; else delete next[sv.service]; setRole(i, { connections: next }); }} aria-label={t('{name} 외부 연결 권한', { name: r.name })}>
                              <option value="">{t('기본({v})', { v: t(ACCESS_LABEL[def]) })}</option>
                              <option value="none">{t(ACCESS_LABEL.none)}</option><option value="read">{t(ACCESS_LABEL.read)}</option><option value="write">{t(ACCESS_LABEL.write)}</option>
                            </select>
                          </label>
                        );
                      })}
                    </div>
                  )}
                  <textarea className="txt area" rows={5} readOnly={readOnly} maxLength={4000} value={r.prompt ?? ''} placeholder={t('비우면 역할 기본 프롬프트를 씁니다')} onChange={(e) => setRole(i, { prompt: e.target.value })} aria-label={t('{name} 프롬프트', { name: r.name })} />
                </td></tr>
              ) : null,
            ];
          })}
        </tbody>
      </table></div>
      {solo && <div className="muted small" style={{ marginTop: 6 }}>{t('역할이 하나면 1인 팀으로 동작: 혼자 수정·테스트·배포까지 함')}</div>}
      {!readOnly && (
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn" type="button" disabled={d.roles.length >= 8} onClick={() => setD({ ...d, roles: [...d.roles, { key: uniqueKey(d.roles, 'review'), name: t('리뷰어'), model: 'opus', mode: 'subagent', tools: 'read' }] })}>{t('역할 추가')}</button>
          <span className="grow" />
          {isNew && <button className="btn" type="button" onClick={onDone}>{t('취소')}</button>}
          {!isNew && dirty && <button className="btn" type="button" onClick={() => setD(structuredClone(tpl))}>{t('되돌리기')}</button>}
          {!isNew && !d.builtin && <ConfirmButton label={t('삭제')} confirmLabel={t('이 템플릿을 지울까요?')} onConfirm={() => void del()} />}
          <button className="btn primary" type="button" disabled={!dirty || invalid || saving} onClick={() => void save()}>{isNew ? t('만들기') : t('저장')}</button>
        </div>
      )}
    </div>
  );
}

/** 프로젝트 기본 템플릿만 펼쳐 두고, 나머지는 한 줄 요약으로 접는다(펼친 상태는 이 기기에 기억). */
function TemplateItem({ tpl, readOnly, defaultFor }: { tpl: TeamTemplate; readOnly: boolean; defaultFor: string[] }) {
  const accounts = useAccountList();
  const key = `hl.tpl.${tpl.id}`;
  const [open, setOpen] = useState(() => { try { const v = localStorage.getItem(key); return v === null ? defaultFor.length > 0 : v === '1'; } catch { return defaultFor.length > 0; } });
  const toggle = () => { setOpen(!open); try { localStorage.setItem(key, open ? '0' : '1'); } catch { /* 저장 안 됨 */ } };
  const sessions = tpl.roles.filter((r) => r.mode === 'session' || r.key === 'pm').length;
  if (open) return (
    <div className="tpl-open">
      <button type="button" className="tpl-fold" onClick={toggle} aria-expanded="true">{t('접기 ▴')}</button>
      <TemplateEditor tpl={tpl} readOnly={readOnly} />
    </div>
  );
  return (
    <button type="button" className="tpl-row" onClick={toggle} aria-expanded="false">
      <span className="tpl-row-t"><b>{tpl.name}</b>{defaultFor.length > 0 && <span className="chip">{t('기본')} · {defaultFor.join(', ')}</span>}{tpl.builtin && <span className="muted small">{t('기본 제공')}</span>}</span>
      <span className="tpl-row-d muted">{tpl.description}</span>
      <span className="tpl-row-r">{tpl.roles.map((r) => <span key={r.key} className="chip">{r.name} · {MODEL_LABEL[r.model]}{r.key !== 'pm' && r.mode === 'session' ? ` · ${t('세션')}` : ''}{r.account && (r.key === 'pm' || r.mode === 'session') ? ` · ${accounts.find((x) => x.id === r.account)?.name ?? t('기본 계정')}` : ''}</span>)}</span>
      <span className="muted small">{t('세션 {n}개 · 펼치기 ▾', { n: sessions })}</span>
    </button>
  );
}

/** 역할 한 줄 편집(맥에서만) — 권한 수준·모델·실행 방식·검증 역할·기본 프롬프트 */
function RoleRow({ r, readOnly, isNew, onDone }: { r: RoleDef; readOnly: boolean; isNew?: boolean; onDone?: () => void }) {
  const [d, setD] = useState<RoleDef>(() => ({ ...r }));
  const [open, setOpen] = useState(!!isNew);
  const dirty = isNew || JSON.stringify(d) !== JSON.stringify(r);
  const keyOk = /^[a-z][a-z0-9_-]{0,19}$/.test(d.key) && !/\d$/.test(d.key);
  const pm = d.key === 'pm';
  const save = async () => {
    const res = await act(() => api(`/api/roles/${encodeURIComponent(d.key)}`, 'PUT', { name: d.name.trim(), description: d.description, tools: d.tools, model: d.model, mode: d.mode, prompt: d.prompt, verify: d.verify }), t('역할을 저장했습니다'));
    if (res !== undefined) { await refreshState(); onDone?.(); }
  };
  const del = async () => { const res = await act(() => api(`/api/roles/${encodeURIComponent(d.key)}`, 'DELETE'), t('역할을 지웠습니다')); if (res !== undefined) await refreshState(); };
  return (
    <>
      <tr>
        <td>{isNew ? <input className="txt key" value={d.key} maxLength={20} onChange={(e) => setD({ ...d, key: e.target.value.toLowerCase() })} aria-label={t('역할 키')} /> : <span className="mono">{d.key}</span>}</td>
        <td>{readOnly ? <b>{d.name}</b> : <input className="txt short" value={d.name} maxLength={20} onChange={(e) => setD({ ...d, name: e.target.value })} aria-label={t('역할 이름')} />}</td>
        <td><select disabled={readOnly || pm} value={d.tools} onChange={(e) => setD({ ...d, tools: e.target.value as ToolPreset })} aria-label={t('{name} 권한', { name: d.name })} title={t(TOOL_PRESET_LABEL[d.tools])}>
          {PRESETS.filter((p) => (pm ? p === 'pm' : p !== 'pm')).map((p) => <option key={p} value={p}>{t(TOOL_PRESET_LABEL[p])}</option>)}
        </select></td>
        <td><select disabled={readOnly} value={d.model} onChange={(e) => setD({ ...d, model: e.target.value as Model })} aria-label={t('{name} 모델', { name: d.name })}>
          <option value="opus">Opus</option><option value="sonnet">Sonnet</option><option value="haiku">Haiku</option>
        </select></td>
        <td>{pm ? <span className="muted small">{t('독립 세션 (고정)')}</span> : <select disabled={readOnly} value={d.mode} onChange={(e) => setD({ ...d, mode: e.target.value as RunMode })} aria-label={t('{name} 실행 방식', { name: d.name })}>
          <option value="session">{t('독립 세션')}</option><option value="subagent">{t('서브에이전트')}</option>
        </select>}</td>
        <td><label className="small" title={t('위험 영역(운영·결제·DB 마이그레이션·인프라·보안) 일에는 검증 역할이 하나 이상 있어야 합니다')}><input type="checkbox" disabled={readOnly || pm} checked={d.verify} onChange={(e) => setD({ ...d, verify: e.target.checked })} /> {t('검증')}</label></td>
        <td className="nowrap">
          <button className="btn" type="button" onClick={() => setOpen(!open)}>{d.prompt ? t('프롬프트 ✎') : t('프롬프트')}</button>
          {!readOnly && dirty && <button className="btn primary" type="button" disabled={!d.name.trim() || !keyOk} onClick={() => void save()}>{isNew ? t('만들기') : t('저장')}</button>}
          {!readOnly && isNew && <button className="btn" type="button" onClick={onDone}>{t('취소')}</button>}
          {!readOnly && !isNew && !r.builtin && <ConfirmButton label={t('삭제')} confirmLabel={t('이 역할을 지울까요?')} onConfirm={() => void del()} />}
        </td>
      </tr>
      {open && (
        <tr><td colSpan={7}>
          <input className="txt grow" value={d.description} maxLength={200} readOnly={readOnly} onChange={(e) => setD({ ...d, description: e.target.value })} aria-label={t('설명')} placeholder={t('설명(총괄이 역할을 고를 때 봄)')} />
          <textarea className="txt area" rows={4} readOnly={readOnly} maxLength={4000} value={d.prompt} placeholder={t('비우면 권한 수준별 기본 프롬프트를 씁니다')} onChange={(e) => setD({ ...d, prompt: e.target.value })} aria-label={t('{name} 프롬프트', { name: d.name })} />
        </td></tr>
      )}
    </>
  );
}

function RoleCatalog({ snap, readOnly }: { snap: StateSnapshot; readOnly: boolean }) {
  const roles = snap.roleCatalog ?? [];
  const [adding, setAdding] = useState(false);
  const [max, setMax] = useState(String(snap.settings.maxTeamMembers ?? 5));
  const saveMax = async () => {
    const n = Number(max);
    if (!Number.isInteger(n) || n < 1 || n > MEMBER_LIMIT_MAX) { void act(() => Promise.reject(new Error(t('1~{max} 사이 정수', { max: MEMBER_LIMIT_MAX })))); return; }
    const res = await act(() => api('/api/settings', 'PUT', { maxTeamMembers: n }), t('팀원 수 상한을 저장했습니다'));
    if (res !== undefined) await refreshState();
  };
  if (!roles.length) return null;
  return (
    <Section title={t('역할')} right={<span>{t('총괄이 일에 맞게 골라 팀을 조립하는 재료 · 권한은 역할에 정해진 수준까지만')}{!readOnly && !adding && <> · <button className="back" type="button" onClick={() => setAdding(true)}>{t('새 역할')}</button></>}</span>}>
      <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>{t('키')}</th><th>{t('역할')}</th><th>{t('권한')}</th><th>{t('모델')}</th><th>{t('실행 방식')}</th><th>{t('검증')}</th><th /></tr></thead>
        <tbody>
          {adding && <RoleRow key="new" r={{ key: '', name: '', description: '', tools: 'read', model: 'sonnet', mode: 'subagent', prompt: '', verify: false, builtin: false }} readOnly={false} isNew onDone={() => setAdding(false)} />}
          {roles.map((r) => <RoleRow key={`${r.key}:${JSON.stringify(r)}`} r={r} readOnly={readOnly} />)}
        </tbody>
      </table></div>
      <div className="row" style={{ marginTop: 8 }}>
        <label className="small">{t('팀원 수 상한(PM 포함)')} <input className="num" type="number" min={1} max={MEMBER_LIMIT_MAX} disabled={readOnly} value={max} onChange={(e) => setMax(e.target.value)} /></label>
        {!readOnly && String(snap.settings.maxTeamMembers ?? 5) !== max && <button className="btn" type="button" onClick={() => void saveMax()}>{t('저장')}</button>}
        <span className="muted small">{t('기본 {d} · 최대 {max}. 늘리면 독립 세션 하나에 메모리 약 0.3~0.4GB 를 더 씁니다(업무 팀·직속 팀 공통).', { d: MEMBER_LIMIT_DEFAULT, max: MEMBER_LIMIT_MAX })}</span>
        <span className="muted small">{t('위험 영역(운영·결제·DB 마이그레이션·인프라·보안) 일에는 검증 역할이 꼭 들어가고, 2명 이상이면 PM 이 있어야 합니다.')}</span>
      </div>
    </Section>
  );
}

export function Templates({ snap }: { snap: StateSnapshot }) {
  const readOnly = snap.access === 'remote';
  const [draft, setDraft] = useState<TeamTemplate | null>(null);
  const startNew = () => {
    setDraft({ id: 'new', name: t('새 팀'), description: '', builtin: false, roles: [
      { key: 'pm', name: 'PM', model: 'opus', mode: 'session', tools: 'pm' },
      { key: 'dev', name: t('개발'), model: 'sonnet', mode: 'subagent', tools: 'write' },
    ] });
  };
  return (
    <>
      <RoleCatalog snap={snap} readOnly={readOnly} />
      <Section title={snap.roleCatalog?.length ? t('추천 구성 프리셋') : t('팀 템플릿')} right={<span>{snap.roleCatalog?.length ? t('예전 템플릿 · 총괄이 역할을 고르지 않을 때 쓰는 기본 구성') : t('총괄이 팀을 구성할 때 고르는 틀 · 바꾸면 다음 팀부터 적용')}{!readOnly && !draft && <> · <button className="back" type="button" onClick={startNew}>{t('새 템플릿')}</button></>}</span>}>
        {readOnly && <div className="ro-note">{t('원격 접속에서는 보기만 할 수 있습니다. 템플릿은 맥에서 바꾸세요.')}</div>}
        <div className="stack">
          {draft && <TemplateEditor key="new" tpl={draft} readOnly={false} isNew existing={snap.templates.map((tp) => tp.id)} onDone={() => setDraft(null)} />}
          {snap.templates.map((tp) => <TemplateItem key={`${tp.id}:${JSON.stringify(tp)}`} tpl={tp} readOnly={readOnly} defaultFor={snap.projects.filter((p) => p.default_template_id === tp.id).map((p) => p.name)} />)}
        </div>
      </Section>
      <p className="note-sample">{t('세션 수와 메모리는 「독립 세션 1개 ≈ 0.5GB」 기준으로 바로 다시 계산됩니다.')}</p>
    </>
  );
}
