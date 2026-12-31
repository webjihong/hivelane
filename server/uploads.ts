import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppConfig } from './config.ts';
import { st } from './i18n.ts';

/**
 * 사람이 붙여 넣거나 끌어 놓은 첨부: 이미지 + 문서(PDF·텍스트·CSV·JSON·코드·docx/xlsx/pptx).
 * ~/.hivelane/uploads/u-<id>.<ext> 에 저장하고, 에이전트는 Read 도구로 연다(이미지·PDF·텍스트는 그대로 읽힘).
 * docx·xlsx·pptx 는 텍스트 추출본(u-<id>.<ext>.txt)을 같이 만들어 그것도 알려 준다(추출 실패면 안내).
 */
export const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
/** 문서 확장자 → 내려줄 형식 */
export const DOC_TYPES: Record<string, string> = {
  pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8', tsv: 'text/tab-separated-values; charset=utf-8',
  json: 'application/json', yaml: 'text/yaml; charset=utf-8', yml: 'text/yaml; charset=utf-8', xml: 'text/plain; charset=utf-8', html: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8',
  toml: 'text/plain; charset=utf-8', ini: 'text/plain; charset=utf-8', sql: 'text/plain; charset=utf-8', sh: 'text/plain; charset=utf-8',
  ts: 'text/plain; charset=utf-8', tsx: 'text/plain; charset=utf-8', js: 'text/plain; charset=utf-8', jsx: 'text/plain; charset=utf-8', mjs: 'text/plain; charset=utf-8', py: 'text/plain; charset=utf-8',
  go: 'text/plain; charset=utf-8', rs: 'text/plain; charset=utf-8', java: 'text/plain; charset=utf-8', kt: 'text/plain; charset=utf-8', swift: 'text/plain; charset=utf-8', rb: 'text/plain; charset=utf-8',
  php: 'text/plain; charset=utf-8', c: 'text/plain; charset=utf-8', h: 'text/plain; charset=utf-8', cpp: 'text/plain; charset=utf-8', cs: 'text/plain; charset=utf-8', css: 'text/plain; charset=utf-8', scss: 'text/plain; charset=utf-8',
  vue: 'text/plain; charset=utf-8', svelte: 'text/plain; charset=utf-8', diff: 'text/plain; charset=utf-8', patch: 'text/plain; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export const OFFICE = new Set(['docx', 'xlsx', 'pptx']);
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_DOC_BYTES = 20 * 1024 * 1024;
const EXTS = [...Object.values(IMAGE_TYPES), ...Object.keys(DOC_TYPES)].join('|');
/** 첨부 파일 id(경로에 쓰는 이름) */
export const UPLOAD_ID = new RegExp(`^u-[a-z0-9]{12}\\.(${EXTS})$`);
/** 글 속 첨부 주소 */
export const UPLOAD_URL_RE = new RegExp(`/api/uploads/(u-[a-z0-9]{12}\\.(?:${EXTS}))`, 'g');

/** 저장(이미지는 형식으로, 문서는 파일 이름 확장자로 판단) */
export async function saveUpload(cfg: AppConfig, type: string, base64: string, name?: string): Promise<string> {
  const fromName = (name?.match(/\.([A-Za-z0-9]+)$/)?.[1] ?? '').toLowerCase();
  const ext = IMAGE_TYPES[type] ?? (fromName === 'jpeg' ? 'jpg' : DOC_TYPES[fromName] ? fromName : fromName === 'markdown' ? 'md' : type === 'application/pdf' ? 'pdf' : type === 'text/plain' ? 'txt' : '');
  if (!ext) throw new Error(st('올릴 수 없는 형식입니다(이미지·PDF·텍스트·CSV·JSON·코드·docx·xlsx·pptx)'));
  const buf = Buffer.from(base64, 'base64');
  if (!buf.length) throw new Error(st('빈 파일입니다'));
  const image = Object.values(IMAGE_TYPES).includes(ext);
  if (image && buf.length > MAX_UPLOAD_BYTES) throw new Error(st('이미지는 10MB 까지입니다'));
  if (!image && buf.length > MAX_DOC_BYTES) throw new Error(st('문서는 20MB 까지입니다'));
  mkdirSync(cfg.uploadsDir, { recursive: true });
  const id = `u-${randomBytes(6).toString('hex')}.${ext}`;
  const p = join(cfg.uploadsDir, id);
  await writeFile(p, buf);
  if (OFFICE.has(ext)) {
    const text = await extractOffice(p, ext);
    if (text?.trim()) await writeFile(`${p}.txt`, text);
  }
  return id;
}

export function readUpload(cfg: AppConfig, id: string): { buf: Buffer; type: string } | null {
  if (!UPLOAD_ID.test(id)) return null;
  const p = join(cfg.uploadsDir, id);
  if (!existsSync(p)) return null;
  const ext = id.split('.').pop()!;
  const type = Object.entries(IMAGE_TYPES).find(([, e]) => e === ext)?.[0] ?? DOC_TYPES[ext] ?? 'application/octet-stream';
  return { buf: readFileSync(p), type };
}

const xmlText = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const exec = promisify(execFile);
async function unzipList(file: string): Promise<string[]> { return (await exec('unzip', ['-Z1', file], { encoding: 'utf8', timeout: 20_000, maxBuffer: 16 << 20 })).stdout.split('\n').filter(Boolean); }
async function unzipRead(file: string, entry: string): Promise<string> { return (await exec('unzip', ['-p', file, entry], { encoding: 'utf8', timeout: 20_000, maxBuffer: 64 << 20 })).stdout; }
/** 하나씩 차례로 푼다 */
async function each<T>(xs: string[], f: (x: string, i: number) => Promise<T>): Promise<T[]> { const out: T[] = []; for (const [i, x] of xs.entries()) out.push(await f(x, i)); return out; }
const num = (s: string) => Number(s.match(/(\d+)/)?.[1] ?? 0);

/** docx·xlsx·pptx → 텍스트(패키지 없이 unzip + XML) · 실패하면 null */
export async function extractOffice(file: string, ext: string): Promise<string | null> {
  try {
    if (ext === 'docx') {
      const x = await unzipRead(file, 'word/document.xml');
      return xmlText(x.replace(/<w:tab\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n').replace(/<\/w:p>/g, '\n')).replace(/\n{3,}/g, '\n\n').trim();
    }
    if (ext === 'pptx') {
      const slides = (await unzipList(file)).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => num(a) - num(b));
      return (await each(slides, async (s, i) => `## ${i + 1}\n` + [...(await unzipRead(file, s)).matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => xmlText(m[1]!)).join('\n'))).join('\n\n').trim();
    }
    if (ext === 'xlsx') {
      const names = await unzipList(file);
      const shared = names.includes('xl/sharedStrings.xml') ? [...(await unzipRead(file, 'xl/sharedStrings.xml')).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText(m[1]!)) : [];
      const book = names.includes('xl/workbook.xml') ? await unzipRead(file, 'xl/workbook.xml') : '';
      const sheetNames = [...book.matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((m) => xmlText(m[1]!));
      const sheets = names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => num(a) - num(b));
      return (await each(sheets, async (s, i) => {
        const rows = [...(await unzipRead(file, s)).matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) => [...r[1]!.matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
          const attrs = c[1]!; const inner = c[2] ?? '';
          const v = inner.match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? inner.match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1] ?? '';
          return /t="s"/.test(attrs) ? shared[Number(v)] ?? '' : xmlText(v);
        }).join('\t'));
        return `## ${sheetNames[i] ?? `Sheet${i + 1}`}\n${rows.join('\n')}`;
      })).join('\n\n').trim();
    }
  } catch { /* 아래 null */ }
  return null;
}

/** 화면용 표기(![이미지](…) · [📎 문서](…)) → 에이전트가 읽을 안내(절대 경로 + Read 도구) */
export function forAgent(cfg: AppConfig, text: string): string {
  return text.replace(new RegExp(`!?\\[([^\\]]*)\\]\\(\\/api\\/uploads\\/(u-[a-z0-9]{12}\\.(${EXTS}))\\)`, 'g'), (_m, name: string, id: string, ext: string) => {
    const p = join(cfg.uploadsDir, id);
    const label = name.replace(/^📎\s*/, '');
    if (Object.values(IMAGE_TYPES).includes(ext)) return `[첨부 이미지${label ? ` ${label}` : ''}: ${p} — Read 도구로 열어서 보고 답에 반영해라]`;
    if (OFFICE.has(ext)) {
      const txt = existsSync(`${p}.txt`) ? `${p}.txt` : null;
      return `[첨부 문서 ${label || id}(${ext}): 원본 ${p}${txt ? ` · 텍스트 추출본 ${txt} — 추출본을 Read 도구로 읽고 답에 반영해라(표·서식이 중요하면 원본도 확인)` : ' — 텍스트 추출에 실패했다. 원본은 Read 로 읽을 수 없으니 사용자에게 PDF 나 텍스트로 다시 올려 달라고 하거나, 필요한 부분을 물어라'}]`;
    }
    return `[첨부 문서 ${label || id}(${ext}): ${p} — Read 도구로 열어 읽고 답에 반영해라${ext === 'pdf' ? '(PDF 는 Read 로 페이지를 읽을 수 있다)' : ''}]`;
  });
}
