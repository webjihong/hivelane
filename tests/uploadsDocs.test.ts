import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { purgeMessages } from '../server/purge.ts';
import { extractOffice, forAgent, readUpload, saveUpload } from '../server/uploads.ts';
import { DEFAULT_ORG } from '../server/store.ts';
import { parseFileLine, attMarkup } from '../web/src/attach.ts';
import { testEnv, tmp } from './helpers.ts';

/** 최소 OOXML 만들기(zip) */
function ooxml(files: Record<string, string>): string {
  const d = tmp('hl-ox-');
  for (const [p, body] of Object.entries(files)) { mkdirSync(join(d, p, '..'), { recursive: true }); writeFileSync(join(d, p), body); }
  const out = join(tmp('hl-oxo-'), 'f.zip');
  execFileSync('zip', ['-qr', out, '.'], { cwd: d });
  return out;
}
const b64 = (p: string) => readFileSync(p).toString('base64');

describe('문서 첨부', () => {
  it('PDF·텍스트·CSV·코드는 확장자로 저장 · 이상한 형식·크기 초과는 거절', async () => {
    const { cfg } = testEnv();
    const pdf = await saveUpload(cfg, 'application/pdf', Buffer.from('%PDF-1.4 x').toString('base64'), '견적서.pdf');
    expect(pdf).toMatch(/^u-[a-z0-9]{12}\.pdf$/);
    expect(readUpload(cfg, pdf)?.type).toBe('application/pdf');
    expect(await saveUpload(cfg, '', Buffer.from('a,b').toString('base64'), 'data.csv')).toMatch(/\.csv$/);
    expect(await saveUpload(cfg, 'text/plain', Buffer.from('x').toString('base64'), 'notes')).toMatch(/\.txt$/);
    expect(await saveUpload(cfg, '', Buffer.from('x').toString('base64'), 'main.ts')).toMatch(/\.ts$/);
    await expect(saveUpload(cfg, 'application/x-msdownload', Buffer.from('MZ').toString('base64'), 'a.exe')).rejects.toThrow();
    await expect(saveUpload(cfg, 'application/pdf', Buffer.alloc(21 * 1024 * 1024).toString('base64'), 'big.pdf')).rejects.toThrow('20MB');
  });

  it('docx·xlsx·pptx 는 텍스트 추출본을 같이 저장하고 에이전트에게 둘 다 알려 준다', async () => {
    const { cfg } = testEnv();
    const docx = ooxml({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>배포 체크리스트</w:t></w:r></w:p><w:p><w:r><w:t>DB 백업 &amp; 확인</w:t></w:r></w:p></w:body></w:document>' });
    const xlsx = ooxml({
      'xl/workbook.xml': '<workbook><sheets><sheet name="매출" sheetId="1"/></sheets></workbook>',
      'xl/sharedStrings.xml': '<sst><si><t>월</t></si><si><t>금액</t></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>12</v></c><c r="B2"><v>3400</v></c></row></sheetData></worksheet>',
    });
    const pptx = ooxml({ 'ppt/slides/slide2.xml': '<p:sld><a:t>둘째</a:t></p:sld>', 'ppt/slides/slide1.xml': '<p:sld><a:t>첫 장 제목</a:t><a:t>본문</a:t></p:sld>' });
    expect(await extractOffice(docx, 'docx')).toBe('배포 체크리스트\nDB 백업 & 확인');
    expect(await extractOffice(xlsx, 'xlsx')).toBe('## 매출\n월\t금액\n12\t3400');
    expect(await extractOffice(pptx, 'pptx')).toBe('## 1\n첫 장 제목\n본문\n\n## 2\n둘째');
    const id = await saveUpload(cfg, '', b64(docx), '체크리스트.docx');
    const p = join(cfg.uploadsDir, id);
    expect(readFileSync(`${p}.txt`, 'utf8')).toContain('배포 체크리스트');
    const said = forAgent(cfg, `이거 봐줘\n\n${attMarkup({ name: '체크리스트.docx', url: `/api/uploads/${id}`, kind: 'file', size: 2048 })}`);
    expect(said).toContain(`원본 ${p}`);
    expect(said).toContain(`텍스트 추출본 ${p}.txt`);
    // 추출 실패(망가진 파일)면 안내
    const bad = await saveUpload(cfg, '', Buffer.from('not a zip').toString('base64'), 'x.pptx');
    expect(existsSync(join(cfg.uploadsDir, `${bad}.txt`))).toBe(false);
    expect(forAgent(cfg, `[📎 x.pptx](/api/uploads/${bad})`)).toContain('텍스트 추출에 실패');
    // PDF·이미지 안내
    const pdf = await saveUpload(cfg, 'application/pdf', Buffer.from('%PDF').toString('base64'), 'a.pdf');
    expect(forAgent(cfg, `[📎 a.pdf · 1KB](/api/uploads/${pdf})`)).toContain('PDF 는 Read 로');
  });

  it('메시지 표기 ↔ 화면 칩 · 메시지를 완전히 지우면 문서와 추출본도 지운다', async () => {
    const { cfg, store } = testEnv();
    const line = attMarkup({ name: '보고서 [최종].pdf', url: '/api/uploads/u-abcdefabcdef.pdf', kind: 'file', size: 1536 });
    expect(line).toBe('[📎 보고서 최종.pdf · 1.5KB](/api/uploads/u-abcdefabcdef.pdf)');
    expect(parseFileLine(line)).toEqual({ name: '보고서 최종.pdf · 1.5KB', src: '/api/uploads/u-abcdefabcdef.pdf', ext: 'pdf' });
    const docx = ooxml({ 'word/document.xml': '<w:p><w:t>비밀</w:t></w:p>' });
    const id = await saveUpload(cfg, '', b64(docx), 'a.docx');
    const c = store.addChat({ role: 'user', body: `[📎 a.docx](/api/uploads/${id})`, org_id: DEFAULT_ORG });
    const r = purgeMessages(store, cfg, [{ src: 'po', id: c.id }], { by: '사용자', dirs: [] });
    expect(r.files).toBe(1);
    expect(existsSync(join(cfg.uploadsDir, id))).toBe(false);
    expect(existsSync(join(cfg.uploadsDir, `${id}.txt`))).toBe(false);
  });
});
