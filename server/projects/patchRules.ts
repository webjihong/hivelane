/**
 * 작업 폴더 정리 패치에서 뺄 파일 기준(설정 › 백업 · ~/.hivelane/backup.json 의 patchRules).
 * 코드 되살리기용 패치에 수집 데이터·이미지·빌드 결과가 들어가 수 GB 가 되는 것을 막는다(12-15 렌시스 2.8GB 패치).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PatchRules } from '../../shared/types.ts';

export const DEFAULT_PATCH_RULES: PatchRules = {
  maxFileMB: 2,
  exts: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'psd', 'mp4', 'mov', 'webm', 'mp3', 'wav', 'm4a', 'zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'pdf', 'dmg', 'pkg', 'exe', 'dll', 'so', 'dylib', 'bin', 'sqlite', 'db', 'parquet', 'arrow', 'npy', 'pt', 'onnx', 'woff', 'woff2', 'ttf', 'otf'],
  dirs: ['.data', 'data', 'node_modules', 'dist', 'build', '.next', 'coverage', 'tmp', '.cache', 'vendor'],
};

export function loadPatchRules(home: string): PatchRules {
  try {
    const c = JSON.parse(readFileSync(join(home, 'backup.json'), 'utf8')) as { patchRules?: Partial<PatchRules> };
    const r = c.patchRules ?? {};
    return {
      maxFileMB: typeof r.maxFileMB === 'number' && r.maxFileMB > 0 ? r.maxFileMB : DEFAULT_PATCH_RULES.maxFileMB,
      exts: Array.isArray(r.exts) ? r.exts.map((x) => String(x).replace(/^\./, '').toLowerCase()).filter(Boolean) : DEFAULT_PATCH_RULES.exts,
      dirs: Array.isArray(r.dirs) ? r.dirs.map((x) => String(x).replace(/^\/+|\/+$/g, '')).filter(Boolean) : DEFAULT_PATCH_RULES.dirs,
    };
  } catch { return DEFAULT_PATCH_RULES; }
}

/** 이 경로를 규칙으로 빼는가(크기·바이너리 여부는 따로) → 이유 */
export function ruleReason(path: string, rules: PatchRules): string | null {
  const parts = path.split('/');
  const dir = parts.slice(0, -1).find((p) => rules.dirs.includes(p));
  if (dir) return `dir:${dir}`;
  const ext = (parts[parts.length - 1]!.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase();
  if (ext && rules.exts.includes(ext)) return `ext:${ext}`;
  return null;
}

/**
 * 패치 텍스트에서 바이너리·규칙에 걸린 파일 부분을 뺀다(백업에 넣을 때). 남긴 텍스트와 뺀 목록.
 */
export function filterPatchText(text: string, rules: PatchRules): { kept: string; excluded: { path: string; reason: string }[] } {
  const parts = text.split(/(?=^diff --git )/m);
  const kept: string[] = [];
  const excluded: { path: string; reason: string }[] = [];
  for (const p of parts) {
    if (!p.startsWith('diff --git ')) { kept.push(p); continue; }
    const path = p.match(/^diff --git a\/(.+?) b\//)?.[1] ?? '?';
    const why = /^GIT binary patch$|^Binary files /m.test(p) ? 'binary' : ruleReason(path, rules);
    if (why) excluded.push({ path, reason: why }); else kept.push(p);
  }
  return { kept: kept.join(''), excluded };
}
