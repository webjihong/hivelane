import { describe, expect, it } from 'vitest';
import { joinTarget, splitTarget } from '../web/src/sshTarget.ts';

describe('sshTarget', () => {
  it('나눈다', () => {
    expect(splitTarget('ec2-user@10.0.0.5:2222')).toEqual({ user: 'ec2-user', host: '10.0.0.5', port: '2222' });
    expect(splitTarget('nas')).toEqual({ user: '', host: 'nas', port: '' });
    expect(splitTarget('root@db.internal')).toEqual({ user: 'root', host: 'db.internal', port: '' });
  });
  it('합친다(22 는 생략)', () => {
    expect(joinTarget('ec2-user', '10.0.0.5', '22')).toBe('ec2-user@10.0.0.5');
    expect(joinTarget('', 'nas', '')).toBe('nas');
    expect(joinTarget(' u ', ' h ', '2222')).toBe('u@h:2222');
    expect(joinTarget('u', '', '22')).toBe('');
  });
  it('왕복', () => {
    for (const s of ['a@b:23', 'b', 'a@b']) { const x = splitTarget(s); expect(joinTarget(x.user, x.host, x.port)).toBe(s); }
  });
});
