import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPrompt, cleanName, explainFailure, ImageGen, insideRoot, pngInfo, resultText } from '../server/imagegen.ts';
import { testEnv } from './helpers.ts';

/** 1×1 RGBA PNG */
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cfc0f01f0005000201a3a2b7a90000000049454e44ae426082', 'hex');

/** 가짜 codex: 받은 인자를 적고, generated_images/<thread>/ 에 PNG 를 n 장 만든다 */
function fakeCodex(dir: string, mode: 'ok' | 'limit' | 'login' | 'none' | 'slow' = 'ok', count = 1): { bin: string; home: string } {
  const home = join(dir, 'codex-home');
  mkdirSync(join(home, 'generated_images'), { recursive: true });
  writeFileSync(join(dir, 'one.png'), PNG);
  const bin = join(dir, 'codex');
  const body = {
    ok: `echo '{"type":"thread.started","thread_id":"th-1"}'; mkdir -p "${home}/generated_images/th-1"; i=1; while [ $i -le ${count} ]; do cp "${dir}/one.png" "${home}/generated_images/th-1/exec-$i.png"; i=$((i+1)); done; echo '{"type":"turn.completed"}'`,
    limit: `echo "ERROR: You've hit your usage limit. Try again later." >&2; exit 1`,
    login: `echo "Error: Not logged in. Run codex login" >&2; exit 1`,
    none: `echo '{"type":"thread.started","thread_id":"th-2"}'; echo "I cannot do that"`,
    slow: `sleep 5`,
  }[mode];
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args.txt"\n${body}\n`);
  chmodSync(bin, 0o755);
  return { bin, home };
}

function setup(mode: Parameters<typeof fakeCodex>[1] = 'ok', count = 1) {
  const { store } = testEnv();
  const dir = mkdtempSync(join(tmpdir(), 'hl-img-'));
  const wt = join(dir, 'wt');
  mkdirSync(wt, { recursive: true });
  const { bin, home } = fakeCodex(dir, mode, count);
  const gen = new ImageGen({ store, codexHome: home, findCodex: () => bin });
  gen.setConfig({ enabled: true, timeoutSec: 30 });
  const caller = { teamId: 's-art', projectId: 'p-game', worktree: wt, by: 'PM' };
  return { store, dir, wt, gen, caller };
}

describe('이미지 생성 — 경로 제한', () => {
  it('worktree 안 상대 경로만', () => {
    const root = mkdtempSync(join(tmpdir(), 'hl-root-'));
    expect(insideRoot(root, 'Assets/Art/Inbox', 'out_dir')).toBe(join(root, 'Assets/Art/Inbox'));
    expect(() => insideRoot(root, '/tmp/x', 'out_dir')).toThrow(/상대 경로/);
    expect(() => insideRoot(root, '~/x', 'out_dir')).toThrow(/상대 경로/);
    expect(() => insideRoot(root, '../other', 'out_dir')).toThrow(/밖/);
    expect(() => insideRoot(root, 'a/../../x', 'out_dir')).toThrow(/밖/);
    expect(() => insideRoot(root, '', 'out_dir')).toThrow();
  });

  it('링크로 밖을 가리키면 거부', () => {
    const root = mkdtempSync(join(tmpdir(), 'hl-root-'));
    const outside = mkdtempSync(join(tmpdir(), 'hl-out-'));
    symlinkSync(outside, join(root, 'escape'));
    expect(() => insideRoot(root, 'escape/icons', 'out_dir')).toThrow(/링크/);
  });

  it('파일 이름 정리', () => {
    expect(cleanName('icon mineral.png', 'x')).toBe('icon_mineral.png');
    expect(cleanName('../../etc/passwd', 'x')).toBe('passwd.png');
    expect(cleanName(undefined, 'img_1')).toBe('img_1.png');
    expect(cleanName('...', 'img')).toBe('img.png');
  });
});

describe('이미지 생성 — 실행', () => {
  it('codex 로 만든 파일을 out_dir 로 복사하고 크기·투명 여부·기록을 남긴다', async () => {
    const { gen, caller, wt, dir, store } = setup();
    const r = await gen.generate(caller, { prompt: 'pixel mineral icon', out_dir: 'Assets/Art/Inbox/icon_mineral_ruins', filename: 'mineral', background: 'transparent' });
    expect(r.ok).toBe(true);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatchObject({ path: 'Assets/Art/Inbox/icon_mineral_ruins/mineral.png', width: 1, height: 1, alpha: true });
    expect(existsSync(join(wt, 'Assets/Art/Inbox/icon_mineral_ruins/mineral.png'))).toBe(true);
    const args = readFileSync(join(dir, 'args.txt'), 'utf8');
    expect(args).toContain('read-only');
    expect(args).toContain('--skip-git-repo-check');
    expect(args).toContain('Only generate images');
    expect(args).toContain('transparent');
    expect(resultText(r)).toContain('mineral.png');
    // 다시 만들면 덮어쓰지 않고 -2
    const r2 = await gen.generate(caller, { prompt: 'again', out_dir: 'Assets/Art/Inbox/icon_mineral_ruins', filename: 'mineral' });
    expect(r2.files[0]!.path).toBe('Assets/Art/Inbox/icon_mineral_ruins/mineral-2.png');
    const recs = gen.records('s-art');
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({ ok: true, n_made: 1, team_id: 's-art', by: 'PM' });
    expect(store.teamDetail('nope')).toBeNull();
    expect(gen.usedToday()).toBe(2);
  });

  it('여러 장은 _1, _2', async () => {
    const { gen, caller } = setup('ok', 2);
    const r = await gen.generate(caller, { prompt: 'two icons', out_dir: 'out', filename: 'ore', n: 2 });
    expect(r.files.map((f) => f.path)).toEqual(['out/ore_1.png', 'out/ore_2.png']);
  });

  it('경로 이탈·참조 이미지 밖·꺼짐·허용 안 됨은 codex 를 부르지 않고 거부', async () => {
    const { gen, caller, dir } = setup();
    expect((await gen.generate(caller, { prompt: 'x icon', out_dir: '../escape' })).error).toMatch(/밖/);
    expect((await gen.generate(caller, { prompt: 'x icon', out_dir: 'out', reference_images: ['/etc/hosts'] })).error).toMatch(/상대 경로/);
    expect((await gen.generate(caller, { prompt: 'x icon', out_dir: 'out', reference_images: ['missing.png'] })).error).toMatch(/없습니다/);
    expect(existsSync(join(dir, 'args.txt'))).toBe(false);
    gen.setConfig({ scope: 'selected', projectIds: ['p-other'], teamIds: [] });
    expect((await gen.generate(caller, { prompt: 'x icon', out_dir: 'out' })).error).toMatch(/허용/);
    expect(gen.allowed('s-art', 'p-game')).toBe(false);
    gen.setConfig({ projectIds: ['p-game'] });
    expect(gen.allowed('s-art', 'p-game')).toBe(true);
    gen.setConfig({ enabled: false });
    expect((await gen.generate(caller, { prompt: 'x icon', out_dir: 'out' })).error).toMatch(/꺼져/);
    expect(gen.allowed('s-art', 'p-game')).toBe(false);
  });

  it('호출당·하루 상한', async () => {
    const { gen, caller } = setup();
    gen.setConfig({ perCallMax: 2, dailyLimit: 2 });
    expect((await gen.generate(caller, { prompt: 'many', out_dir: 'out', n: 3 })).error).toMatch(/한 번에 2장/);
    expect((await gen.generate(caller, { prompt: 'one', out_dir: 'out' })).ok).toBe(true);
    expect((await gen.generate(caller, { prompt: 'one', out_dir: 'out' })).ok).toBe(true);
    const r = await gen.generate(caller, { prompt: 'one more', out_dir: 'out' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/오늘 이미지 상한\(2장\)/);
  });

  it('구독 한도·로그인·이미지 없음은 알아보기 쉬운 이유로', async () => {
    const lim = setup('limit');
    expect((await lim.gen.generate(lim.caller, { prompt: 'x icon', out_dir: 'o' })).error).toMatch(/사용 한도/);
    const l = setup('login');
    expect((await l.gen.generate(l.caller, { prompt: 'x icon', out_dir: 'o' })).error).toMatch(/codex login/);
    const n = setup('none');
    expect((await n.gen.generate(n.caller, { prompt: 'x icon', out_dir: 'o' })).error).toMatch(/만들어지지 않았습니다/);
    expect(explainFailure('', null, true, 300)).toMatch(/시간 제한\(300초\)/);
    expect(explainFailure('429 Too Many Requests', 1, false, 300)).toMatch(/사용 한도/);
  });

  it('시간 제한을 넘으면 멈춘다', async () => {
    const s = setup('slow');
    s.store.setKv('image_gen', { ...s.gen.config(), timeoutSec: 1 }); // 설정 화면 최소값(30초)을 건너뛰어 빨리 시험
    const r = await s.gen.generate(s.caller, { prompt: 'x icon', out_dir: 'o' });
    expect(r.error).toMatch(/시간 제한/);
  }, 15_000);

  it('동시에 하나씩(줄 세움)', async () => {
    const { gen, caller } = setup();
    let maxBusy = 0;
    const tick = setInterval(() => { if (gen.view().running) maxBusy = Math.max(maxBusy, 1); }, 5);
    const rs = await Promise.all([1, 2, 3].map((i) => gen.generate(caller, { prompt: `icon ${i}`, out_dir: 'q', filename: 'q' })));
    clearInterval(tick);
    expect(rs.every((r) => r.ok)).toBe(true);
    expect(rs.map((r) => r.files[0]!.path).sort()).toEqual(['q/q-2.png', 'q/q-3.png', 'q/q.png']);
    expect(gen.view().queue).toBe(0);
  });

  it('지시문·PNG 머리 읽기', () => {
    const p = buildPrompt({ prompt: 'ore', out_dir: 'o', size: '1024x1024', background: 'transparent' }, 2, 1);
    expect(p).toContain('exactly 2 images');
    expect(p).toContain('1024x1024');
    expect(p).toContain('reference');
    const f = join(mkdtempSync(join(tmpdir(), 'hl-png-')), 'a.png');
    writeFileSync(f, PNG);
    expect(pngInfo(f)).toEqual({ width: 1, height: 1, alpha: true });
  });
});
