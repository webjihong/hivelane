import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixKeyPerm, importKey, isPrivateKeyText, listKeys, parseFingerprint, validKeyName } from '../server/sshKeys.ts';

describe('SSH 키 관리', () => {
  it('키 목록: 개인 키만, 종류·지문·권한·쓰는 곳', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hl-keys-'));
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'dev.pem')]);
    writeFileSync(join(dir, 'config'), 'Host x\n');
    writeFileSync(join(dir, 'notes.txt'), 'hello');
    chmodSync(join(dir, 'dev.pem'), 0o644);
    const keys = await listKeys((p) => (p.endsWith('dev.pem') ? ['서버 › api'] : []), dir);
    expect(keys.map((k) => k.name)).toEqual(['dev.pem']);
    expect(keys[0]).toMatchObject({ type: 'ED25519', bits: 256, permOk: false, mode: '644', usedBy: ['서버 › api'] });
    expect(keys[0]!.fingerprint).toMatch(/^SHA256:/);
    fixKeyPerm('dev.pem', dir);
    expect(statSync(join(dir, 'dev.pem')).mode & 0o777).toBe(0o600);
  });

  it('가져오기: 0600 으로 저장, 같은 이름·잘못된 이름·개인 키 아닌 것은 거절', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hl-keys-'));
    const text = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----';
    const p = importKey('prod.pem', text, dir);
    expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(readFileSync(p, 'utf8').endsWith('\n')).toBe(true);
    expect(() => importKey('prod.pem', text, dir)).toThrow();
    expect(() => importKey('../evil', text, dir)).toThrow(/이름/);
    expect(() => importKey('x.pem', 'not a key', dir)).toThrow(/개인 키/);
    expect(validKeyName('known_hosts')).toBe(false);
    expect(isPrivateKeyText('-----BEGIN RSA PRIVATE KEY-----')).toBe(true);
    expect(parseFingerprint('256 SHA256:abc me@mac (ED25519)')).toEqual({ bits: 256, fingerprint: 'SHA256:abc', type: 'ED25519' });
  });
});
