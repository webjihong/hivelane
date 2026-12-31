/** 여러 화면이 함께 쓰는 라벨·작은 조각. */
import { fileIcon, parseFileLine } from './attach.ts';
import { shortName, splitTeamRefs } from '../../shared/teamRefs.ts';
import { teamName, useTeamNames } from './teamNames.ts';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { STAGES, type AgentView, type Priority, type TeamState, type TeamView } from '../../shared/types.ts';
import { avatar, toolKind } from './art.ts';
import { t } from './i18n.ts';

export const STATE_LABEL: Record<TeamState, string> = {
  running: t('가동중'), paused: t('일시정지'), waiting_human: t('정지 · 확인 필요'), queued: t('생산대기'), done: t('생산완료'), failed: t('실패'),
  idle: t('대기'), down: t('응답 없음'), reviving: t('되살리는 중'), archived: t('보관됨'),
};
export const PRI: Record<Priority, string> = { urgent: t('긴급'), normal: t('보통'), low: t('낮음') };
/** 기록에 남은 이름(예전 「PO」)을 화면 이름으로 */
export function whoLabel(l: string | null | undefined): string { return l === 'PO' || l === '총괄' ? t('총괄') : l === 'PO 엔진' || l === '총괄 엔진' ? t('총괄 엔진') : l === '사용자' ? t('사용자') : l ?? ''; }
export const KIND_LABEL: Record<string, string> = { instruction: t('지시'), handoff: t('넘김'), question: t('질문'), reply: t('답변'), report: t('보고'), review: t('검토'), engine: t('총괄 엔진') };
export const MODE_LABEL = { session: t('독립 세션'), subagent: t('서브에이전트') };
export const AGENT_STATE_LABEL = { busy: t('작업 중'), idle: t('쉬는 중'), stop: t('일시정지') };

/** 로봇 그림(내부에서 esc 된 SVG 문자열). */
export function Robot({ agent, cls }: { agent: Pick<AgentView, 'model' | 'role_key' | 'role_name'>; cls?: string }) {
  return <span className="robot" dangerouslySetInnerHTML={{ __html: avatar(agent.model, toolKind(agent.role_key, agent.role_name), agent.role_name, cls) }} />;
}
export function Html({ html, className }: { html: string; className?: string }) {
  return <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function Steps({ stage }: { stage: number }) {
  return (
    <div className="steps">
      {STAGES.map((s, i) => (
        <span key={s} className="steps-i">
          {i > 0 && <span className="arrow">›</span>}
          <span className={`step ${i < stage ? 'done' : i === stage ? 'now' : ''}`}>{t(s)}</span>
        </span>
      ))}
    </div>
  );
}

/** lamp 색은 상태 클래스로. 직속 팀 상태는 가까운 색으로 옮긴다. */
export function lampState(s: TeamState): string {
  if (s === 'down') return 'waiting_human';
  if (s === 'reviving') return 'paused';
  if (s === 'idle') return 'queued';
  return s;
}

const pad = (n: number) => String(n).padStart(2, '0');
export function hhmm(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const now = new Date();
  const same = d.toDateString() === now.toDateString();
  return same ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function duration(ms: number): string {
  if (ms < 0) ms = 0;
  const m = Math.floor(ms / 60000);
  if (m < 1) return t('방금');
  if (m < 60) return t('{m}분', { m });
  const h = Math.floor(m / 60);
  if (h < 24) return t('{h}시간 {m}분', { h, m: m % 60 });
  return t('{d}일 {h}시간', { d: Math.floor(h / 24), h: h % 24 });
}
export function elapsed(tm: TeamView, now: number): string {
  if (!tm.started_at) return '-';
  const end = tm.finished_at ? new Date(tm.finished_at).getTime() : now;
  return duration(end - new Date(tm.started_at).getTime());
}
export function agoSec(iso: string | null, now: number): string {
  if (!iso) return t('기록 없음');
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 120) return t('{s}초 전', { s });
  return t('{d} 전', { d: duration(s * 1000) });
}
export const money = (n: number) => `$${n.toFixed(2)}`;
/** 팀·팀원 금액 설명: 실제 청구가 아니라 쓴 토큰을 API 요금표로 환산한 값 */
export const COST_TIP = t('API 환산 금액: 쓴 토큰을 Claude API 요금표로 환산한 추정치입니다. 구독(Pro·Max) 로그인이면 실제로 청구되지 않고, 실제로 줄어드는 건 사이드바의 「토큰 N% 사용」입니다. Codex 계정·이미지 생성은 금액이 없어 빠집니다.');
/** 「API 환산 $1.23」 + 마우스를 올리면 설명 */
export function Cost({ usd, sep = '' }: { usd: number; /** 앞에 붙일 구분(예: ' · ') — 숨기면 같이 숨김 */ sep?: string }) {
  if (!useCostShown()) return null;
  return <>{sep}<span className="cost" title={COST_TIP}>{t('API 환산')} {money(usd)}</span></>;
}
/** 비용($) 표시 설정(설정 › 일반 「비용 표시」 · 켬일 때만 true) */
export const costShownIn = (s: { settings?: { showCost?: boolean | null } } | null | undefined): boolean => s?.settings?.showCost === true;
// App 이 스냅샷을 받을 때마다 넣는다(ui 가 store 를 불러오지 않게 — 시험 환경에서 store 는 브라우저 전역을 만진다)
let costOn = false;
const costSubs = new Set<() => void>();
export function setCostShown(v: boolean): void { if (v !== costOn) { costOn = v; costSubs.forEach((f) => f()); } }
export const costShown = (): boolean => costOn;
export function useCostShown(): boolean { return useSyncExternalStore((f) => { costSubs.add(f); return () => { costSubs.delete(f); }; }, () => costOn, () => costOn); }

/** 한 번 더 누르게 하는 버튼(중단·삭제 등). */
export function ConfirmButton({ label, confirmLabel, onConfirm, className = 'btn', disabled }: { label: string; confirmLabel: string; onConfirm: () => void; className?: string; disabled?: boolean }) {
  const [ask, setAsk] = useState(false);
  if (!ask) return <button className={className} type="button" disabled={disabled} onClick={() => setAsk(true)}>{label}</button>;
  return (
    <span className="confirm">
      <span>{confirmLabel}</span>
      <button className="btn danger" type="button" onClick={() => { setAsk(false); onConfirm(); }}>{t('확인')}</button>
      <button className="btn" type="button" onClick={() => setAsk(false)}>{t('취소')}</button>
    </span>
  );
}

export function Section({ title, sub, right, children }: { title: ReactNode; sub?: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="section-h"><h2>{title}</h2>{right ?? (sub ? <span>{sub}</span> : null)}</div>
      {children}
    </section>
  );
}

/** 총괄 글: 줄바꿈과 **굵게** 정도만. HTML 은 넣지 않는다. */
/** 굵게·코드·[글](주소)·맨 주소 링크. 링크는 safeHref 를 통과한 것만. */
const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]\n]+\]\([^\s)]+\)|https?:\/\/[^\s<>()[\]]+[^\s<>()[\].,;:!?'"」』])/;
function link(k: number, href: string, label: ReactNode): ReactNode {
  const h = safeHref(href);
  if (!h) return label;
  return <a key={k} href={h} {...(h.startsWith('http') ? { target: '_blank', rel: 'noreferrer' } : {})}>{label}</a>;
}
/** 팀 칩: 「이름 · id」 · 누르면 그 팀 화면 · 긴 제목은 줄이고 전체는 툴팁 */
export function TeamChip({ id, name }: { id: string; name: string }) {
  return <a className="team-ref" href={`#team-${id}`} title={`${name} · ${id}`}><span className="team-ref-n">{shortName(name)}</span><span className="team-ref-id">{id}</span></a>;
}
/** 글 속 팀 id → 팀 칩(모르는 id 는 그대로) */
function teamRefs(text: string, key: number): ReactNode[] {
  if (!/(?:tm|s)-[a-z0-9]{6}/.test(text)) return [text];
  return splitTeamRefs(text, (id) => { const n = teamName(id); return n ? { name: n } : undefined; })
    .map((p, j) => (typeof p === 'string' ? p : <TeamChip key={`${key}-${j}`} id={p.id} name={p.name} />));
}
function inline(line: string): ReactNode[] {
  return line.split(INLINE).flatMap((seg, k): ReactNode[] => {
    if (seg.startsWith('**') && seg.endsWith('**') && seg.length > 4) return [<b key={k}>{teamRefs(seg.slice(2, -2), k)}</b>];
    if (seg.startsWith('`') && seg.endsWith('`') && seg.length > 2) {
      // `tm-…` 처럼 팀 id 하나만 감싼 것은 칩으로(칩에도 id 가 그대로 보임)
      const code = seg.slice(1, -1);
      const n = /^(?:tm|s)-[a-z0-9]{6,12}$/.test(code) ? teamName(code) : undefined;
      return [n ? <TeamChip key={k} id={code} name={n} /> : <code key={k}>{code}</code>];
    }
    const m = seg.match(/^\[([^\]\n]+)\]\(([^\s)]+)\)$/);
    if (m) return [link(k, m[2]!, m[1]!)];
    if (/^https?:\/\//.test(seg)) return [link(k, seg, seg)];
    return teamRefs(seg, k);
  });
}

/** 줄바꿈 없는 긴 문단(180자↑)은 문장 끝에서 나눠 한 줄씩 보여 준다. 소수점·약어는 나누지 않는다. */
export function splitSentences(line: string): string[] {
  if (line.length < 180) return [line];
  const parts = line.split(/(?<=(?:[다요음함됨임죠니까]|[)」』"'])[.!?])\s+(?=\S)/u);
  return parts.length > 1 ? parts : [line];
}

type Block = { t: 'code'; lines: string[] } | { t: 'p'; lines: string[] } | { t: 'img'; src: string; alt: string } | { t: 'file'; src: string; name: string; ext: string } | { t: 'h'; text: string } | { t: 'ul'; items: string[] } | { t: 'ol'; items: string[]; /** 글에 적힌 번호 */ nums: number[] } | { t: 'table'; rows: string[][] };

/** 보일 번호: 글에 적힌 그대로. 모든 줄이 같은 번호(「1.」만 적은 목록)면 차례로 센다 */
export const olNumbers = (nums: number[]): number[] => (nums.every((n) => n === nums[0]) ? nums.map((n, i) => n + i) : nums);

/** 가벼운 마크다운: 제목·목록·표·굵게·코드. 첫 줄이 「결론」이면 강조한다. */
export function RichText({ text }: { text: string }) {
  useTeamNames(); // 팀 이름 사전이 오면 다시 그림
  const blocks: Block[] = [];
  const last = () => blocks[blocks.length - 1];
  let code: { t: 'code'; lines: string[] } | null = null;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trimEnd();
    let m: RegExpMatchArray | null;
    // ``` 코드 블록: 안은 그대로(팀 id 도 바꾸지 않음)
    if (/^\s*```/.test(line)) { if (code) code = null; else { code = { t: 'code', lines: [] }; blocks.push(code); } continue; }
    if (code) { code.lines.push(raw); continue; }
    if (!line.trim()) { blocks.push({ t: 'p', lines: [] }); continue; }
    if ((m = line.match(/^\s*!\[([^\]]*)\]\((\/api\/uploads\/u-[a-z0-9]{12}\.(?:png|jpg|gif|webp))\)\s*$/))) { blocks.push({ t: 'img', alt: m[1]!, src: m[2]! }); continue; }
    { const f = parseFileLine(line); if (f) { blocks.push({ t: 'file', ...f }); continue; } }
    if ((m = line.match(/^\s{0,3}#{1,4}\s+(.*)$/))) { blocks.push({ t: 'h', text: m[1]! }); continue; }
    if ((m = line.match(/^\s*[-*•]\s+(.*)$/))) { const b = last(); if (b?.t === 'ul') b.items.push(m[1]!); else blocks.push({ t: 'ul', items: [m[1]!] }); continue; }
    if ((m = line.match(/^\s*(\d{1,9})[.)]\s+(.*)$/))) {
      // 빈 줄만 사이에 있으면 같은 목록이다
      const b = blocks.findLast((x) => x.t !== 'p' || x.lines.length > 0);
      if (b?.t === 'ol') { b.items.push(m[2]!); b.nums.push(Number(m[1])); } else blocks.push({ t: 'ol', items: [m[2]!], nums: [Number(m[1])] });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
      const cells = line.trim().slice(1, -1).split('|').map((c) => c.trim());
      const b = last(); if (b?.t === 'table') b.rows.push(cells); else blocks.push({ t: 'table', rows: [cells] });
      continue;
    }
    const split = splitSentences(line);
    if (split.length > 1) { blocks.push({ t: 'p', lines: [] }); blocks.push({ t: 'p', lines: split }); blocks.push({ t: 'p', lines: [] }); continue; }
    const b = last(); if (b?.t === 'p' && b.lines.length) b.lines.push(line); else blocks.push({ t: 'p', lines: [line] });
  }
  const shown = blocks.filter((b) => (b.t !== 'p' && b.t !== 'code') || b.lines.length);
  // 두 자리부터는 번호가 왼쪽에서 잘리지 않게 자리를 넓힌다(한 글 안의 목록은 모두 같은 폭)
  const digits = Math.max(1, ...shown.flatMap((b) => (b.t === 'ol' ? olNumbers(b.nums).map((n) => String(n).length) : [])));
  const pad = digits > 1 ? { paddingLeft: `calc(${digits}ch + 14px)` } : undefined;
  return (
    <div className="rt">
      {shown.map((b, i) => {
        if (b.t === 'code') return <div key={i} className="rt-code-w"><pre className="rt-code"><code>{b.lines.join('\n')}</code></pre><button type="button" className="rt-copy" aria-label={t('코드 복사')} onClick={(e) => { const sel = e.currentTarget.previousElementSibling; void import('./copy.ts').then((m) => m.copyWithToast(b.lines.join('\n'), { select: sel })); }}>{t('복사')}</button></div>;
        if (b.t === 'file') return <a key={i} className="rt-file" href={b.src} target="_blank" rel="noreferrer" title={t('첨부 문서 열기')}><span aria-hidden="true">{fileIcon(b.ext)}</span><span className="rt-file-n">{b.name}</span><span className="rt-file-e">{b.ext.toUpperCase()}</span></a>;
        if (b.t === 'img') return <a key={i} href={b.src} target="_blank" rel="noreferrer"><img className="rt-img" src={b.src} alt={b.alt || t('첨부 이미지')} loading="lazy" /></a>;
        if (b.t === 'h') return <div key={i} className="rt-h">{inline(b.text)}</div>;
        if (b.t === 'ul') return <ul key={i}>{b.items.map((x, j) => <li key={j}>{inline(x)}</li>)}</ul>;
        if (b.t === 'ol') { const nums = olNumbers(b.nums); return <ol key={i} style={pad}>{b.items.map((x, j) => <li key={j} value={nums[j]}>{inline(x)}</li>)}</ol>; }
        if (b.t === 'table') return <div key={i} className="rt-table"><table><thead><tr>{b.rows[0]!.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead><tbody>{b.rows.slice(1).map((r, j) => <tr key={j}>{r.map((c, k) => <td key={k}>{inline(c)}</td>)}</tr>)}</tbody></table></div>;
        const lead = i === 0 && /^\**\s*(결론|conclusion|bottom line|summary)/i.test(b.lines[0]!);
        const sentences = b.lines.length > 2 && b.lines.every((l) => l.length < 400) && b.lines.join(' ').length >= 180;
        return <p key={i} className={lead ? 'rt-lead' : sentences ? 'rt-sent' : undefined}>{b.lines.map((l, j) => <span key={j}>{j > 0 && <br />}{inline(l)}</span>)}</p>;
      })}
    </div>
  );
}

/** 링크는 #·/·http(s) 만 허용. */
export function safeHref(h: string): string | null {
  if (h.startsWith('#') || (h.startsWith('/') && !h.startsWith('//'))) return h;
  if (/^https?:\/\//i.test(h)) return h;
  return null;
}
