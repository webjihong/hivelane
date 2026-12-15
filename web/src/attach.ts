/** 첨부 파일 공통: 받는 형식 · 아이콘 · 크기 표시 · 메시지 표기 */
export const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
export const DOC_EXT = ['pdf', 'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'yaml', 'yml', 'xml', 'html', 'log', 'toml', 'ini', 'sql', 'sh', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'py', 'go', 'rs', 'java', 'kt', 'swift', 'rb', 'php', 'c', 'h', 'cpp', 'cs', 'css', 'scss', 'vue', 'svelte', 'diff', 'patch', 'docx', 'xlsx', 'pptx'];
export const IMAGE_MAX = 10 * 1024 * 1024;
export const DOC_MAX = 20 * 1024 * 1024;
/** 파일 고르기 창의 accept */
export const ACCEPT = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', ...DOC_EXT.map((e) => `.${e}`)].join(',');

export const extOf = (name: string): string => (name.match(/\.([A-Za-z0-9]+)$/)?.[1] ?? '').toLowerCase();
export const isImageFile = (f: { type: string; name: string }): boolean => f.type.startsWith('image/') && IMAGE_EXT.includes(f.type.slice(6).replace('jpeg', 'jpg')) || IMAGE_EXT.includes(extOf(f.name));
export const isDocFile = (f: { type: string; name: string }): boolean => !isImageFile(f) && (DOC_EXT.includes(extOf(f.name)) || f.type === 'application/pdf' || f.type.startsWith('text/'));

export function fileIcon(ext: string): string {
  if (ext === 'pdf') return '📕';
  if (['docx'].includes(ext)) return '📘';
  if (['xlsx', 'csv', 'tsv'].includes(ext)) return '📊';
  if (['pptx'].includes(ext)) return '📙';
  if (['json', 'yaml', 'yml', 'xml', 'toml', 'ini'].includes(ext)) return '🧾';
  if (['md', 'markdown', 'txt', 'log'].includes(ext)) return '📄';
  return '📃';
}
export function fmtSize(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}
/** 메시지 안 표기: 이미지는 ![이름](주소), 문서는 [📎 이름 · 크기](주소) */
export const attMarkup = (a: { name: string; url: string; kind?: 'image' | 'file'; size?: number }): string =>
  a.kind === 'file' ? `[📎 ${a.name.replace(/[[\]]/g, '')}${a.size ? ` · ${fmtSize(a.size)}` : ''}](${a.url})` : `![${a.name}](${a.url})`;
/** 메시지 줄이 문서 첨부인가 → 이름·주소 */
export function parseFileLine(line: string): { name: string; src: string; ext: string } | null {
  const m = line.match(/^\s*\[📎\s*([^\]]*)\]\((\/api\/uploads\/u-[a-z0-9]{12}\.([a-z0-9]+))\)\s*$/);
  return m ? { name: m[1]!, src: m[2]!, ext: m[3]! } : null;
}
