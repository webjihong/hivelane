import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { ACCEPT, attMarkup, DOC_MAX, extOf, fileIcon, fmtSize, IMAGE_MAX, isDocFile, isImageFile } from './attach.ts';
import { api, toast } from './store.ts';
import { ApiError, clearSendKey, newKey, SEND_MS, sendKey, uploadMs, type SendOpts } from './send.ts';
import { t } from './i18n.ts';
import { addAttTo, afterSent, editDraft, loadDraft, saveDraft, switchDraft, type Att, type DraftState } from './drafts.ts';
import { QuoteChip, setQuote, useQuote } from './Quote.tsx';
import { withQuote } from './quotes.ts';
import { comboOf, keysOf, prettyKey } from './shortcuts.ts';


function toBase64(f: Blob): Promise<string> {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] ?? ''); r.onerror = () => rej(r.error); r.readAsDataURL(f); });
}

/**
 * 지시·질문 입력칸: Enter 보내기 · Shift+Enter 줄바꿈 · Esc/취소로 진행 중인 응답 취소 ·
 * 이미지 붙여넣기·끌어놓기·첨부(에이전트가 Read 도구로 본다).
 */
/** 올리는 중이거나 실패한 첨부. 실패하면 파일을 들고 있다가 다시 올린다 */
interface Up { id: string; /** 올리기 시작한 입력창 */ k: string | undefined; file: File; /** 다시 올려도 한 번만 저장되게 */ key: string; since: number; error: string | null; ctl: AbortController }

export type SendMode = 'queue' | 'inject' | 'first';

export function ChatInput({ placeholder, label, button = t('보내기'), working = false, onSend, onCancel, cancelLabel = t('취소'), draftKey, typeTarget = false, modes = false }: {
  /** AI 탭에서 아무 글자나 치면 이 입력창으로(typeToInput.ts) */
  typeTarget?: boolean;
  placeholder: string; label: string; button?: string; working?: boolean; /** 이 값별로 쓰다 만 글을 남긴다(예: 'po', 'team:<id>') */ draftKey?: string;
  /** o 를 요청에 그대로 넘긴다(시간 제한·취소·같은 글 한 번만) */ onSend: (text: string, mode?: SendMode, o?: SendOpts) => Promise<boolean>; onCancel?: () => Promise<unknown>; cancelLabel?: string;
  /** 생각 중일 때 보내는 방식 고르기(보내기 ▾ · ⌘Enter 지금 반영 · ⇧⌘Enter 먼저 처리) */ modes?: boolean;
}) {
  // 초안은 입력창(draftKey)마다 따로: 키가 바뀌면(조직 전환·다른 팀) 지금 글을 원래 키에 두고 새 키의 초안을 읽는다
  const [d, setD] = useState<DraftState>(() => ({ key: draftKey, ...loadDraft(draftKey) }));
  const cur = d.key === draftKey ? d : switchDraft(d, draftKey);
  if (cur !== d) setD(cur);
  const { text, atts } = cur;
  const keyRef = useRef(draftKey);
  keyRef.current = draftKey;
  const setText = (v: string) => { if (!v.trim() && !atts.length) clearSendKey(draftKey); setFailed(null); setD((x) => ({ ...x, text: v })); };
  const setAtts = (f: (a: Att[]) => Att[]) => setD((x) => ({ ...x, atts: f(x.atts) }));
  // 보내는 중(입력창별): 시작 시각과 취소. 대답이 없으면 failed 에 이유를 두고 글은 그대로 둔다
  const [out, setOut] = useState<{ k: string | undefined; since: number; ctl: AbortController } | null>(null);
  const [failed, setFailed] = useState<{ k: string | undefined; text: string; maybe: boolean; mode?: SendMode } | null>(null);
  const sending = !!out;
  const [ups, setUps] = useState<Up[]>([]);
  const gone = useRef(new Set<string>());
  const mine = ups.filter((u) => u.k === draftKey);
  const uploading = mine.filter((u) => !u.error).length;
  const [, tick] = useState(0);
  useEffect(() => { if (!sending && !uploading) return; const h = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(h); }, [sending, uploading]);
  const [drag, setDrag] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);

  const grow = () => { const el = ta.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 220)}px`; };
  useEffect(() => { if (d.key === draftKey) saveDraft(d.key, d); }, [d, draftKey]);
  useEffect(() => { requestAnimationFrame(grow); }, [draftKey]);
  useEffect(() => { requestAnimationFrame(grow); }, []);
  // 다른 화면으로 가면 이 입력창은 사라진다: 그 뒤에 끝난 보내기·올리기는 저장된 초안을 고치고, 다시 연 입력창이 새로 읽는다
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    const on = (e: Event) => { const k = (e as CustomEvent<string>).detail; if (k === keyRef.current) setD({ key: k, ...loadDraft(k) }); };
    window.addEventListener('hl-draft', on);
    return () => { live.current = false; window.removeEventListener('hl-draft', on); };
  }, []);
  const here = (k: string | undefined) => live.current && k === keyRef.current;
  // 「이 답변에 이어서 질문」: 인용 칩(입력창별) · 인용을 고르면 입력창에 포커스
  const quote = useQuote(draftKey);
  useEffect(() => {
    const on = (e: Event) => { if ((e as CustomEvent<string>).detail === keyRef.current) ta.current?.focus(); };
    window.addEventListener('hl-quote-focus', on);
    return () => window.removeEventListener('hl-quote-focus', on);
  }, []);
  const upload = async (files: File[]) => {
    const ok = files.filter((f) => isImageFile(f) || isDocFile(f));
    const bad = files.filter((f) => !ok.includes(f));
    if (bad.length) toast(t('올릴 수 없는 형식: {names} — 이미지·PDF·텍스트·CSV·JSON·코드·docx·xlsx·pptx 만 됩니다', { names: bad.map((f) => f.name).join(', ') }), 'crit');
    const list: Up[] = [];
    for (const f of ok) {
      const img = isImageFile(f);
      if (f.size > (img ? IMAGE_MAX : DOC_MAX)) { toast(img ? t('{name}: 10MB 를 넘습니다', { name: f.name || t('이미지') }) : t('{name}: 문서는 20MB 까지입니다', { name: f.name }), 'crit'); continue; }
      list.push({ id: newKey(), k: keyRef.current, file: f, key: newKey(), since: Date.now(), error: null, ctl: new AbortController() });
    }
    setUps((l) => [...l, ...list]);
    for (const u of list) await put(u);
  };
  const dropUp = (u: Up) => { gone.current.add(u.id); u.ctl.abort(); setUps((l) => l.filter((x) => x.id !== u.id)); };
  /** 하나 올리기. 실패하면 칩을 남겨 다시 올릴 수 있게 한다 */
  const put = async (u: Up) => {
    if (gone.current.has(u.id)) return;
    const f = u.file; const img = isImageFile(f);
    setUps((l) => l.map((x) => (x.id === u.id ? { ...u, since: Date.now(), error: null } : x)));
    try {
      const r = await api<{ id: string; url: string }>('/api/uploads', 'POST', { type: f.type, name: f.name, data: await toBase64(f) }, { key: u.key, ms: uploadMs(f.size), signal: u.ctl.signal });
      if (gone.current.has(u.id)) return;
      setUps((l) => l.filter((x) => x.id !== u.id));
      const name = f.name && f.name !== 'image.png' ? f.name : t('이미지');
      const att: Att = img ? { id: r.id, url: r.url, name } : { id: r.id, url: r.url, name: f.name, kind: 'file', size: f.size };
      // 올리는 사이 다른 입력창으로 갔으면 원래 입력창의 초안에 붙인다
      if (!here(u.k)) addAttTo(u.k, att);
      else setAtts((a) => [...a, img && name === t('이미지') ? { ...att, name: t('이미지{n}', { n: a.length + 1 }) } : att]);
    } catch (e) {
      if (gone.current.has(u.id)) return;
      const why = e instanceof Error ? e.message : String(e);
      if (!live.current) { toast(`${f.name || t('이미지')} · ${t('못 올림 · {why}', { why })}`, 'crit'); return; }
      setUps((l) => l.map((x) => (x.id === u.id ? { ...x, error: why } : x)));
    }
  };
  const [menu, setMenu] = useState(false);
  const send = async (mode?: SendMode) => {
    const v = text.trim();
    if ((!v && !atts.length) || sending || uploading) return;
    const body = withQuote(quote, [v, ...atts.map(attMarkup)].filter(Boolean).join('\n\n'));
    // 서버 한도(MSG_MAX)를 넘으면 보내기 전에 알려 준다(입력한 글은 그대로 남김)
    if (body.length > 100_000) { toast(t('글이 너무 깁니다({n}자). 한 번에 10만 자까지 보낼 수 있습니다. 나눠 보내거나 파일로 첨부하세요.', { n: body.length.toLocaleString() }), 'crit'); return; }
    const k = keyRef.current;
    const sent = { text, atts };
    const ctl = new AbortController();
    let err: ApiError | null = null;
    const m = working && modes ? mode : undefined;
    setFailed(null);
    setOut({ k, since: Date.now(), ctl });
    const ok = await onSend(body, m, { key: sendKey(k, body), ms: SEND_MS, signal: ctl.signal, onFail: (e) => { err = e; } }).catch(() => false);
    setOut(null);
    const e = err as ApiError | null;
    if (!ok) {
      if (!e) return;
      setFailed({ k, text: e.message, maybe: e.why !== 'refused', mode: m });
      if (!here(k)) toast(`${e.why === 'refused' ? t('보내지 못했습니다') : t('보냈는지 확인하지 못했습니다')} · ${e.message}`, 'crit');
      return;
    }
    clearSendKey(k);
    // 보낸 입력창에서 보낸 것만 지운다(기다리는 동안 이어 쓴 글·다른 입력창의 글은 그대로)
    if (here(k)) { setD((x) => afterSent(x, sent)); requestAnimationFrame(grow); } else editDraft(k, (x) => afterSent(x, sent));
    setQuote(k, null);
  };
  const cancel = async () => { if (onCancel && working) await onCancel(); };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return; // 한글 조합 중 Enter 는 글자 확정
    // 생각 중일 때: ⌘Enter = 지금 작업에 반영 · ⇧⌘Enter = 멈추고 먼저(설정 › 단축키에서 바꿈)
    if (working && modes) {
      const combo = comboOf(e.nativeEvent);
      if (combo && keysOf('chat.inject').includes(combo)) { e.preventDefault(); void send('inject'); return; }
      if (combo && keysOf('chat.first').includes(combo)) { e.preventDefault(); void send('first'); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); void send(); return; }
    if (e.key === 'Escape') {
      if (working && onCancel) { e.preventDefault(); void cancel(); }
      else if (late) { e.preventDefault(); out!.ctl.abort(); }
      else if (atts.length) { e.preventDefault(); setAtts(() => []); }
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.items].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter((f): f is File => !!f);
    if (files.length) { e.preventDefault(); void upload(files); }
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => { e.preventDefault(); setDrag(false); void upload([...e.dataTransfer.files]); };

  const waited = out && out.k === draftKey ? Math.round((Date.now() - out.since) / 1000) : 0;
  const late = waited >= 2;
  return (
    <div className={`ci${drag ? ' drag' : ''}`} onDragOver={(e) => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDrag(true); } }} onDragLeave={() => setDrag(false)} onDrop={onDrop}>
      {quote && <QuoteChip q={quote} onClear={() => setQuote(draftKey, null)} />}
      {(atts.length > 0 || mine.length > 0) && (
        <div className="ci-atts">
          {atts.map((a) => (
            <div key={a.id} className={`ci-att${a.kind === 'file' ? ' file' : ''}`}>{a.kind === 'file' ? <span className="ci-file" title={a.name}><span className="ci-file-i" aria-hidden="true">{fileIcon(extOf(a.name))}</span><span className="ci-file-n">{a.name}</span><span className="ci-file-s">{extOf(a.name).toUpperCase()}{a.size ? ` · ${fmtSize(a.size)}` : ''}</span></span> : <img src={a.url} alt={a.name} />}<button type="button" className="ci-x" aria-label={t('{name} 빼기', { name: a.name })} onClick={() => setAtts((l) => l.filter((x) => x.id !== a.id))}>×</button></div>
          ))}
          {mine.map((u) => (
            <div key={u.id} className={`ci-att file up${u.error ? ' err' : ''}`} role={u.error ? 'alert' : undefined}>
              <span className="ci-file" title={u.error ?? u.file.name}><span className="ci-file-n">{u.file.name || t('이미지')}</span><span className="ci-file-s">{u.error ? t('못 올림 · {why}', { why: u.error }) : `${t('올리는 중…')}${Date.now() - u.since > 3000 ? ` ${t('{n}초', { n: Math.round((Date.now() - u.since) / 1000) })}` : ''}`}</span></span>
              {u.error && <button type="button" className="ci-re" onClick={() => void put({ ...u, ctl: new AbortController() })}>{t('다시')}</button>}
              <button type="button" className="ci-x" aria-label={u.error ? t('{name} 빼기', { name: u.file.name || t('이미지') }) : t('{name} 올리기 취소', { name: u.file.name || t('이미지') })} onClick={() => dropUp(u)}>×</button>
            </div>
          ))}
        </div>
      )}
      {failed && failed.k === draftKey && !sending && (
        <div className="ci-fail" role="alert">
          <span><b>{failed.maybe ? t('보냈는지 확인하지 못했습니다') : t('보내지 못했습니다')}</b> · {failed.text}{failed.maybe ? ` · ${t('글과 첨부는 그대로 있습니다. 이미 전달됐더라도 다시 보내면 두 번 가지 않습니다.')}` : ''}</span>
          <button type="button" className="btn sm" disabled={uploading > 0} onClick={() => void send(failed.mode)}>{t('다시 보내기')}</button>
        </div>
      )}
      {late && <div className="ci-fail wait" role="status"><span>{t('서버의 대답을 기다리는 중 · {n}초', { n: waited })}</span></div>}
      <div className="ci-row">
        <div className="ci-box">
          <textarea ref={ta} rows={1} value={text} placeholder={placeholder} aria-label={label} {...(typeTarget ? { 'data-type-target': '' } : {})} onChange={(e) => { setText(e.target.value); grow(); }} onKeyDown={onKey} onPaste={onPaste} />
          <button type="button" className="ci-clip" title={t('이미지·문서 첨부 (붙여넣기·끌어놓기도 됨 · PDF·텍스트·CSV·JSON·코드·docx·xlsx·pptx)')} aria-label={t('파일 첨부')} onClick={() => file.current?.click()}>
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5l-8.6 8.6a5 5 0 0 1-7.1-7.1l8.6-8.6a3.4 3.4 0 0 1 4.8 4.8l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          <input ref={file} type="file" accept={ACCEPT} multiple hidden onChange={(e) => { void upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
        </div>
        {/* 진행 중이고 새로 쓴 게 없으면 보내기 자리에 취소. 쓰는 중이면 보내기(진행 중에도 추가 지시 가능) */}
        {late
          ? <button className="btn ci-send ci-cancel" type="button" onClick={() => out!.ctl.abort()}>{t('보내기 취소')}</button>
          : working && onCancel && !text.trim() && !atts.length
          ? <button className="btn ci-send ci-cancel" type="button" onClick={() => void cancel()} title="Esc">{cancelLabel}</button>
          : working && modes ? (
            <span className="ci-split">
              <button className="btn primary ci-send" type="button" disabled={sending || uploading > 0 || (!text.trim() && !atts.length)} onClick={() => void send()} title={t('지금 일이 끝나면 차례대로 처리')}>{button}</button>
              <button className="btn primary ci-more" type="button" aria-label={t('보내는 방식')} aria-expanded={menu} disabled={sending || uploading > 0 || (!text.trim() && !atts.length)} onClick={() => setMenu((v) => !v)}>▾</button>
              {menu && (
                <span className="ci-menu" role="menu" onMouseLeave={() => setMenu(false)}>
                  <button type="button" role="menuitem" onClick={() => { setMenu(false); void send(); }}>🕒 {t('보내기(차례대로)')}<kbd>Enter</kbd></button>
                  <button type="button" role="menuitem" onClick={() => { setMenu(false); void send('inject'); }}>＋ {t('지금 작업에 반영')}<kbd>{keysOf('chat.inject').map(prettyKey)[0] ?? ''}</kbd></button>
                  <button type="button" role="menuitem" onClick={() => { setMenu(false); void send('first'); }}>⏸ {t('멈추고 먼저 처리')}<kbd>{keysOf('chat.first').map(prettyKey)[0] ?? ''}</kbd></button>
                </span>
              )}
            </span>
          ) : <button className="btn primary ci-send" type="button" disabled={sending || uploading > 0 || (!text.trim() && !atts.length)} onClick={() => void send()}>{button}</button>}
      </div>
      <div className="ci-hint muted">{t('Enter 보내기 · Shift+Enter 줄바꿈')}{onCancel ? ` · ${t('Esc 진행 취소')}` : ''} · {t('이미지·문서 붙여넣기·끌어놓기')}</div>
    </div>
  );
}
