import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBash, judgeBash } from '../server/agents/guard.ts';
import { Orchestrator, type TurnRunner } from '../server/teams/orchestrator.ts';
import { HeavySlots } from '../server/po/slots.ts';
import { NullNotifier } from '../server/notify/index.ts';
import { DEFAULT_BLOCKED } from '../server/store.ts';
import { sleep } from '../server/util.ts';
import type { TurnResult, TurnSpec } from '../server/agents/runner.ts';
import { makeRepo, testEnv } from './helpers.ts';

const until = async (f: () => boolean, ms = 5000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timeout'); await sleep(20); } };
const W = '/w/repo-t1';
const no = (c: string, cwd = W) => checkBash(c, cwd, [W], []);
const here = (body: string, cmd = "node - <<'EOF'") => `${cmd}\n${body}\nEOF`;

describe('폴더 밖 쓰기: 글자가 아니라 실제 쓰기 대상만', () => {
  const pass: [string, string][] = [
    ['시험 코드 안 주소', here("await page.goto(base + '/products/P1'); const ok = a > '/products/P2';")],
    ['정규식 1', here('els.filter(e => /\\/products\\/P1$/.test(e.getAttribute("href")))')],
    ['정규식 2', here('list.filter(x=>/[.]js/.test(x.name)).length')],
    ['화살표 함수 뒤 정규식', here('const f = (x) => /cart|wish|PAGE/i.test(x)')],
    ['검색 패턴', "grep -rn 'Error: >/#418' web | head"],
    ['heredoc 으로 파일 만들기', here('<a href="x">/text</a>', "mkdir -p .qa && cat > .qa/x.html <<'EOF'")],
    ['node -e 따옴표 안', `node -e "const r = xs.map(x=>/g/.test(x))"`],
    ['커밋 메시지', `git log --grep 'a > /etc/hosts'`],
    ['[[ ]] 비교', '[[ "$a" > /b ]] && echo x'],
    ['셈', 'echo $(( 3 > 2 )); (( i > 1 )) || true'],
    ['주석', "echo ok # > /etc/hosts it's fine"],
    ['임시 폴더', 'D=$(mktemp -d); echo x > $D/a; echo y > /tmp/b 2>/dev/null'],
    ['폴더 안 변수·cd', 'R=$(pwd); cd src && echo x > $R/a.txt && echo y > ../b.txt'],
    ['하위 셸의 cd 는 밖으로 안 나옴', '(cd /etc && ls); echo x > a.txt'],
    ['읽기 쪽 인자', 'cp /etc/hosts ./hosts; sed -n 1p /etc/hosts; dd if=/dev/zero of=./z count=1'],
    ['sed 스크립트의 /', "sed -i '' '/foo/d' a.txt; sed -i.bak -e '/x/d' a.txt; sed -i '/x/d' a.txt"],
    ['목록의 파일 고치기', `for f in $(git ls-files 'src/*.ts'); do sed -i '' 's/a/b/' "$f"; done`],
    ['다른 컴퓨터', "ssh host 'echo x > /etc/y'; rsync -a dist/ user@host:/srv/app/"],
    ['컨테이너 안', `docker exec c bash -c 'echo x > /etc/y'; docker exec -i c sh <<'EOF'\necho x > /etc/y\nEOF`],
    ['치환 안 heredoc·따옴표', "echo \"$(cat <<'EOF'\nit's > /etc/x (ok\nEOF\n)\" > note.txt"],
    ['2>&1', 'npm test > out.log 2>&1; ls >&2'],
    ['앞 폴더를 아는 변수', 'while read -r f; do echo x > out/$f; done < list'],
  ];
  it.each(pass)('통과: %s', (_n, c) => { expect(no(c)).toBeNull(); });

  const block: [string, string][] = [
    ['>', 'echo x > /Users/x/a'], ['>>', 'echo x >> /etc/hosts'], ['>|', 'echo x >| /etc/hosts'], ['&>', 'ls &> /etc/x'], ['>&', 'ls >& /etc/x'], ['2>', 'ls 2> /etc/x'], ['<>', 'cat <> /etc/x'],
    ['명령 없는 >', '> /etc/x'], ['붙여 쓴 것', 'echo x>/etc/x'], ['따옴표', 'echo x > "/Users/x/a b"'], ['끊어 쓴 따옴표', `echo x > /e"tc"/'x'`], ['줄 이음', 'echo x > \\\n /etc/x'],
    ['~', 'echo x > ~/.zshrc'], ['$HOME', 'echo x > $HOME/.zshrc'], ['"${HOME}"', 'echo x > "${HOME}/.zshrc"'], ['변수', 'D=/etc; echo x > $D/y'], ['변수 이어 붙임', 'A=/e; A+=tc; echo x > "$A/y"'], ['기본값', 'echo x > ${OUT:-/etc/y}'],
    ['..', 'echo x > ../other/a'], ['중간 ..', 'echo x > src/../../other/a'], ['/tmp/..', 'echo x > /tmp/../etc/x'],
    ['cd', 'cd /x && echo a > y'], ['cd ..', 'cd .. ; echo a > y'], ['cd 뒤 치환', 'cd "$(dirname /etc/hosts)" && tee y'], ['pushd', 'pushd /etc; touch y'],
    ['tee', 'echo x | tee /etc/x'], ['tee -a 여러 개', 'echo x | tee -a ok.txt /etc/x'], ['tee >( )', 'echo x | tee >(cat > /etc/x)'],
    ['cp', 'cp a /etc/b'], ['cp -t', 'cp -t /etc a b'], ['mv', 'mv a ~/b'], ['install', 'install -m 755 a /usr/local/bin/a'], ['ln', 'ln -s a /usr/local/bin/a'], ['dd', 'dd if=a of=/etc/x'], ['디스크', 'dd if=a of=/dev/disk2'],
    ['sed -i', "sed -i '' 's/a/b/' /etc/hosts"], ['sed -i -e', "sed -i -e 's/a/b/' ok.txt /etc/hosts"], ['perl -pi', "perl -pi -e 's/a/b/' /etc/hosts"], ['truncate', 'truncate -s 0 /etc/x'], ['rsync', 'rsync -a --exclude x src/ /srv/app/'], ['rsync 옵션이 뒤', 'rsync -a src/ /srv/app/ --exclude x'], ['중괄호', 'touch {ok,/etc/x}'], ['curl -o', 'curl -sLo /usr/local/bin/x https://e.com/x'],
    ['bash -c', "bash -c 'echo x > /etc/y'"], ['bash -lc 중첩', `bash -lc "sh -c 'echo x > /etc/y'"`], ['sh <<EOF', here('echo x > /etc/y', 'sh <<EOF')], ["bash <<'EOF'", here('cd /etc\ntouch y', "bash <<'EOF'")], ['<<-', "bash <<-'EOF'\n\techo x > /etc/y\n\tEOF"], ['파이프로 sh', "echo 'echo x > /etc/y' | sh"], ['eval', `eval "echo x > /etc/y"`],
    ['만든 스크립트 실행', here('echo x > /etc/y', "cat > a.sh <<'EOF'") + '\nbash a.sh'],
    ['치환', 'echo $(echo x > /etc/y)'], ['큰따옴표 안 치환', 'echo "a $(echo x > /etc/y)"'], ['백틱', 'echo `echo x > /etc/y`'], ['셈 안 치환', 'echo $(( $(echo 1 > /etc/y) + 1 ))'], ['$( (…) )', 'echo $( (echo x > /etc/y) )'], ['heredoc 본문의 치환', here('$(echo x > /etc/y)', 'cat <<EOF')],
    ['env', 'env A=1 tee /etc/x'], ['timeout', 'timeout 5 cp a /etc/x'], ['xargs', 'echo a | xargs -I{} cp {} /etc/'], ['xargs 입력이 대상', 'echo /etc/x | xargs touch'], ['find -exec', "find /etc -name x -exec sed -i '' s/a/b/ {} +"], ['for', 'for f in ok.txt /etc/x; do echo a > "$f"; done'], ['배열', 'A=(ok.txt /etc/x); touch "${A[@]}"'],
    ['하위 셸 뒤 >', '(echo a; echo b) > /etc/x'], ['블록 뒤 >', 'if true; then echo a; fi > /etc/x'], ['주석 끝 \\', '# 메모 \\\necho x > /etc/y'], ['함수', 'f(){ echo x > /etc/y; }; f'], ['같은 명령의 링크', 'ln -s /etc here; echo x > here/y'], ['awk', `awk '{print > "/etc/x"}' a`], ['ssh localhost', "ssh localhost 'echo x > /etc/y'"],
    ['모르는 앞붙이 뒤 bash -c', `scripts/lock.sh qa bash -c 'echo x > /etc/y'`],
    ['해석 못 함(따옴표 안 닫힘)', `echo "x > /etc/y`],
  ];
  it.each(block)('막힘: %s', (_n, c) => { expect(no(c)).toMatch(/밖 경로|알 수 없습니다/); });

  it('값을 알 수 없는 대상은 막고, 경로를 그대로 적으라고 알려 준다', () => {
    expect(no('echo x > "$OUT_FILE"')).toMatch(/알 수 없습니다[\s\S]*경로를 그대로 적어/);
    expect(no('cd "$SOMEWHERE"; echo x > a')).toMatch(/알 수 없습니다/);
  });

  it('디스크의 심볼릭 링크 · source 한 파일의 변수', () => {
    const d = realpathSync(mkdtempSync('/tmp/hl-sw-')); const w = join(d, 'w'); mkdirSync(w);
    symlinkSync(homedir(), join(w, 'out')); symlinkSync(homedir(), join(d, 'tmp-out'));
    writeFileSync(join(w, 'lib.sh'), 'BAD=/etc\nGOOD=./sub\n');
    const c = (x: string) => checkBash(x, w, [w], []);
    expect(c('echo x > out/y')).toMatch(/밖 경로/);
    expect(c(`echo x > ${d}/tmp-out/y`)).toMatch(/밖 경로/); // 임시 폴더의 링크로 돌아 나가기
    expect(c('source lib.sh; echo x > $BAD/y')).toMatch(/밖 경로/);
    expect(c('source ./lib.sh; echo x > $GOOD/y')).toBeNull();
  });

  it('거부 문구: 무엇을 쓰기 대상으로 봤는지와 다음에 할 일 · 막힌 패턴은 승인 대상이 아님', () => {
    const r = { writableRoots: [W], blocked: ['npm\\s+publish'], approval: { patterns: ['db:prod'] } };
    const v = judgeBash('cp a /etc/x', W, r);
    expect(v).toMatchObject({ do: 'ask', outside: '/etc/x(cp 의 쓰기 대상)' });
    expect(v.do === 'ask' && v.reason).toMatch(/\/etc\/x\(cp 의 쓰기 대상\)[\s\S]*쓸 수 있는 곳[\s\S]*request_approval/);
    expect(judgeBash('npm publish > /etc/x', W, r).do).toBe('block');
    expect(judgeBash('npm run db:prod > /etc/x', W, r)).toMatchObject({ do: 'ask', why: expect.stringContaining('db:prod') });
    expect(no('cp a /etc/x')).toContain('승인을 요청할 수 없으니');
  });
});

describe('승인 요청 → 승인 → 실행(실행 판정과 같은 함수)', () => {
  type Tools = { requestApproval: (c: string, r: string) => string };
  for (const mode of ['mine', 'isolated'] as const) {
    it(`${mode}: 폴더 밖 쓰기는 접수되고 사람에게 간다 · 승인되면 그 명령만 1번`, async () => {
      const { cfg, store } = testEnv();
      const project = store.insertProject({ name: 'hivelane', path: makeRepo(), base_ref: 'main', deps_strategy: 'none', heavy_patterns: [], blocked_patterns: DEFAULT_BLOCKED, memory_paths: [], default_template_id: null, git_mode: 'none', protected_branches: ['prod'] });
      const specs: TurnSpec[] = []; const said: string[] = []; const cmd = `cp a.txt ${homedir()}/hl-x.txt`;
      const runner: TurnRunner = { async runTurn(spec): Promise<TurnResult> {
        specs.push(spec);
        if (specs.length === 1) { const t = spec.toolsImpl as Tools; said.push(t.requestApproval('cp a.txt b.txt', '안쪽'), t.requestApproval(cmd, '사용자에게 줄 파일')); }
        return { ok: true, subtype: 'success', text: '', costUsd: 0, sessionId: 's', interrupted: false, error: null, contextTokens: 10 };
      } };
      const orch = new Orchestrator({ cfg, store, runner, slots: new HeavySlots(2), notifier: new NullNotifier() });
      const team = orch.createStanding({ name: 'h', project_id: project.id, template_id: 'tpl-ops', brief: 'b' });
      store.updateTeam(team.id, { env_mode: mode });
      orch.message(team.id, '해라', 'user');
      await until(() => !!store.getTeam(team.id)!.question);
      await orch.idle();
      expect(said[0]).toContain('승인 없이 실행할 수 있다');
      expect(said[1]).toContain('승인을 요청했다');
      const q = JSON.parse(store.getTeam(team.id)!.question!);
      expect(q).toMatchObject({ kind: 'approval', command: cmd });
      expect(q.po_review).toBeUndefined();
      expect(q.text).toContain('작업 폴더 밖에 쓰기');
      const judge = (s: TurnSpec) => judgeBash(cmd, s.cwd, { writableRoots: s.writableRoots!, blocked: s.blockedPatterns!, approval: s.approval });
      expect(judge(specs[0]!).do).toBe('ask');
      expect(specs[0]!.approval!.take(cmd)).toBe(false);
      orch.message(team.id, '승인', 'user');
      await until(() => specs.length > 1);
      await orch.idle();
      expect(specs[1]!.approval!.take(`${cmd}2`)).toBe(false);
      expect(specs[1]!.approval!.take(cmd)).toBe(true);
      expect(specs[1]!.approval!.take(cmd)).toBe(false);
      // cd 로 옮긴 폴더에서만 막힌 명령: 실제로 막힌 기록으로 접수된다
      specs[1]!.approval!.denied!('echo x > ../y', { why: '작업 폴더 밖 쓰기: ../y', outside: '../y' });
      expect((specs[1]!.toolsImpl as Tools).requestApproval('echo x > ../y', 'x')).toContain('승인을 요청했다');
    });
  }
});
