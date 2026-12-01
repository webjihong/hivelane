import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitCodeOf, installKind, isNewer, UpdateChecker } from '../server/updates.ts';
import { testEnv } from './helpers.ts';

const release = (tag: string) => (async () => new Response(JSON.stringify({ tag_name: tag, html_url: `https://github.com/webjihong/hivelane/releases/tag/${tag}`, published_at: '2026-11-27T00:00:00Z', body: '- 고친 것' }), { status: 200 })) as unknown as typeof fetch;

describe('새 버전 확인', () => {
  it('버전 비교는 숫자로', () => {
    expect(isNewer('1.0.10', '1.0.9')).toBe(true);
    expect(isNewer('v1.1.0', '1.0.2')).toBe(true);
    expect(isNewer('1.0.2', '1.0.2')).toBe(false);
    expect(isNewer('1.0.1', '1.0.2')).toBe(false);
    expect(isNewer('2.0.0-beta', '1.9.9')).toBe(true);
  });

  it('설치 방식: Caskroom 이 있으면 brew, 앱 안 서버면 app, 아니면 source', () => {
    expect(installKind((p) => p === '/opt/homebrew/Caskroom/hivelane', { ELECTRON_RUN_AS_NODE: '1' })).toBe('brew');
    expect(installKind((p) => p === '/opt/homebrew/Caskroom/hivelane', {})).toBe('source');
    expect(installKind(() => false, { ELECTRON_RUN_AS_NODE: '1' })).toBe('app');
    expect(installKind(() => false, {})).toBe('source');
  });

  it('새 버전이 있으면 알려 주고, 같은 버전 알림은 한 번만', async () => {
    const { store } = testEnv();
    const sent: string[] = [];
    let changed = 0;
    const u = new UpdateChecker({ store, current: '1.0.2', kind: 'brew', fetch: release('v1.0.3'), notify: (title) => sent.push(title), onChange: () => changed++ });
    expect(u.view()).toMatchObject({ current: '1.0.2', latest: null, hasUpdate: false });
    const v = await u.check();
    expect(v).toMatchObject({ latest: '1.0.3', hasUpdate: true, install: 'brew', error: null });
    expect(v.url).toContain('v1.0.3');
    await u.check();
    expect(sent).toHaveLength(1);
    expect(changed).toBe(2);
  });

  it('최신이면 알림 없음 · 실패해도 마지막 결과는 남는다', async () => {
    const { store } = testEnv();
    const sent: string[] = [];
    const ok = new UpdateChecker({ store, current: '1.0.3', kind: 'app', fetch: release('v1.0.3'), notify: (t) => sent.push(t), onChange: () => {} });
    expect((await ok.check()).hasUpdate).toBe(false);
    const down = new UpdateChecker({ store, current: '1.0.3', kind: 'app', fetch: (async () => new Response('', { status: 503 })) as unknown as typeof fetch, notify: (t) => sent.push(t), onChange: () => {} });
    const v = await down.check();
    expect(v.latest).toBe('1.0.3');
    expect(v.error).toContain('503');
    expect(sent).toHaveLength(0);
  });
});

describe('앱에서 brew 업데이트', () => {
  const fakeBrew = (dir: string, body: string) => {
    const p = join(dir, 'brew');
    writeFileSync(p, `#!/bin/sh\necho "brew $*"\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const waitFor = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); };

  it('brew 로 깐 경우에만, update → upgrade --cask hivelane 을 돌리고 결과를 남긴다', async () => {
    const { store } = testEnv();
    const dir = mkdtempSync(join(tmpdir(), 'hl-brew-'));
    let changed = 0;
    const u = new UpdateChecker({ store, current: '1.0.5', kind: 'brew', brew: fakeBrew(dir, 'exit 0'), upgradeLog: join(dir, 'logs', 'up.log'), diskVersion: () => '1.1.0', notify: () => {}, onChange: () => changed++ });
    expect(u.view().upgrade).toBeNull();
    expect(u.upgrade().upgrade?.state).toBe('running');
    expect(u.upgrade().upgrade?.state).toBe('running'); // 두 번 눌러도 하나만
    await waitFor(() => u.view().upgrade?.state !== 'running');
    const s = u.view().upgrade!;
    expect(s).toMatchObject({ state: 'done', from: '1.0.5', installed: '1.1.0' });
    expect(s.log).toContain('brew update --quiet');
    expect(s.log).toContain('brew upgrade --cask hivelane');
    expect(s.log).not.toContain('__HIVELANE_BREW_EXIT__');
    expect(changed).toBeGreaterThanOrEqual(2);
  });

  it('brew 가 실패하면 failed 와 출력', async () => {
    const { store } = testEnv();
    const dir = mkdtempSync(join(tmpdir(), 'hl-brew-'));
    const u = new UpdateChecker({ store, current: '1.0.5', kind: 'brew', brew: fakeBrew(dir, 'case "$1" in upgrade) echo "Error: permission denied" >&2; exit 1;; esac'), upgradeLog: join(dir, 'up.log'), diskVersion: () => '1.0.5', notify: () => {}, onChange: () => {} });
    u.upgrade();
    await waitFor(() => u.view().upgrade?.state !== 'running');
    expect(u.view().upgrade).toMatchObject({ state: 'failed', installed: '1.0.5' });
    expect(u.view().upgrade?.log).toContain('permission denied');
  });

  it('DMG·소스 설치는 거절', () => {
    const { store } = testEnv();
    for (const kind of ['app', 'source'] as const) {
      const u = new UpdateChecker({ store, current: '1.0.5', kind, upgradeLog: '/tmp/x.log', notify: () => {}, onChange: () => {} });
      expect(() => u.upgrade()).toThrow();
    }
  });

  it('종료 표시 읽기', () => {
    expect(exitCodeOf('...\n__HIVELANE_BREW_EXIT__ 0\n')).toBe(0);
    expect(exitCodeOf('__HIVELANE_BREW_EXIT__ 1')).toBe(1);
    expect(exitCodeOf('still running')).toBeNull();
  });
});
