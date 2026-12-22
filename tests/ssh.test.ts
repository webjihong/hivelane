import { mkdtempSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { isReadOnlyCommand, parseFindList, parseForward, parseSshConfig, parseTarget, shQuote, sshArgs } from '../server/ssh.ts';

// 소켓 경로 상한(104바이트) 때문에 짧은 자리가 필요하다 — 긴 자리면 제품이 실제로 쓰는 /tmp/hl-ssh-<uid> 로 간다
const short = mkdtempSync('/tmp/hl-ssh-t-');
afterAll(() => rmSync(short, { recursive: true, force: true }));

describe('SSH 도우미', () => {
  it('접속 대상: user@host:port · 별칭 · 잘못된 값 거절', () => {
    expect(parseTarget('deploy@10.0.0.5:2222')).toEqual({ dest: 'deploy@10.0.0.5', port: 2222 });
    expect(parseTarget('prod-api')).toEqual({ dest: 'prod-api', port: null });
    expect(() => parseTarget('-oProxyCommand=x')).toThrow();
    expect(() => parseTarget('a b')).toThrow();
  });

  it('포워딩: L·R·D 형식', () => {
    expect(parseForward('L 5432:localhost:5432')).toEqual({ type: 'L', spec: '5432:localhost:5432' });
    expect(parseForward('d 1080')).toEqual({ type: 'D', spec: '1080' });
    expect(() => parseForward('L 5432')).toThrow();
  });

  it('ssh 인자: 포트·키·명령·터널', () => {
    const a = sshArgs({ target: 'u@h:2200', identity: '~/.ssh/id', command: 'htop', home: short });
    expect(a).toContain('-p'); expect(a).toContain('2200');
    expect(a.slice(-3)).toEqual(['-t', 'u@h', 'htop; exec $SHELL -l']);
    const t = sshArgs({ target: 'bastion', forward: 'L 5432:db:5432', home: short });
    expect(t.slice(-6)).toEqual(['-N', '-L', '5432:db:5432', '-o', 'ExitOnForwardFailure=yes', 'bastion']);
  });

  it('~/.ssh/config 에서 와일드카드가 아닌 Host 만', () => {
    const c = parseSshConfig('Host *\n  ServerAliveInterval 30\nHost prod api-1\n  HostName 10.0.0.5\n  User deploy\n  Port 2222\n# Host x\nHost dev\n  HostName dev.example.com');
    expect(c).toEqual([{ alias: 'prod', hostname: '10.0.0.5', user: 'deploy', port: 2222 }, { alias: 'api-1', hostname: '10.0.0.5', user: 'deploy', port: 2222 }, { alias: 'dev', hostname: 'dev.example.com' }]);
  });

  it('AI 점검은 읽기 전용 명령만', () => {
    const okList = ['uptime', 'df -h', 'free -m', 'systemctl status nginx', 'docker ps', 'docker logs --tail 100 api', 'journalctl -u api -n 200 --no-pager', 'tail -n 50 /var/log/syslog | grep -i error', 'kubectl get pods -A', 'ps aux | sort -k3 -r | head'];
    for (const ok of okList) expect(isReadOnlyCommand(ok), ok).toBe(true);
    const gt = String.fromCharCode(62);
    const noList = ['rm -rf /tmp/x', 'systemctl restart nginx', 'docker rm api', `echo hi ${gt} out.txt`, 'uptime; reboot', 'cat $(whoami)', 'find / -delete', 'kubectl delete pod x', 'git push', 'curl -X POST http://x', 'uptime && shutdown'];
    for (const no of noList) expect(isReadOnlyCommand(no), no).toBe(false);
  });

  it('원격 목록 파싱 · 인용', () => {
    expect(parseFindList('d\t4096\t1700000000.5\tlogs\nf\t12\t1700000001\ta b.txt\n')).toEqual([{ name: 'logs', dir: true, size: 4096, mtime: 1700000000500 }, { name: 'a b.txt', dir: false, size: 12, mtime: 1700000001000 }]);
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
  });
});
