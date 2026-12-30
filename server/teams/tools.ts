import { VERSION } from '../version.ts';
import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { TodoBasis } from '../../shared/types.ts';
import { IMAGE_SIZES, type ImageRequest } from '../imagegen.ts';

/** 모델이 ToolSearch 없이 바로 쓰도록 항상 로드 */
const T: typeof tool = (n, d, s, h, x) => tool(n, d, s, h, { ...x, alwaysLoad: true });


export interface TeamTools {
  setPlan(items: string[], estMin?: (number | null)[], todos?: number[][], skip?: { id: number; reason: string }[]): string;
  /** 받은 할 일 여러 개 가운데 하나를 끝냄 */
  todoDone?(id: number, result: string): Promise<string>;
  /** 팀이 스스로 정한 것·찾은 결함을 「할 일」 화면에 올린다 */
  recordDecision?(p: { title: string; kind: 'self' | 'defect'; basis?: TodoBasis; why: string }): string;
  reportProgress?(percent: number, doing: string): string;
  checkItem(index: number, done: boolean): string;
  setStage(stage: number): string;
  delegate(roleKey: string, instruction: string): Promise<string>;
  /** browser = 사람이 브라우저 창에서 직접 할 일(지금 보던 탭을 맥에 띄운다) */
  askHuman(question: string, options: string[], browser?: { doneUrl?: string }): string | Promise<string>;
  requestApproval(command: string, reason: string, money?: boolean): string;
  requestTools(tools: string[], reason: string): string;
  report(status: 'done' | 'failed', summary: string): string;
  readTeamRecords(teamId: string, query: string): string;
  /** 일이 커졌을 때 총괄에게 팀 확장을 요청(1인 팀 → PM·QA 등 · 여러 명인 팀 → 인원 더하기) */
  requestExpand?(reason: string, members: { role: string; count?: number }[]): string;
  /** 다른 팀의 완료·PR 병합을 기다린다(사람을 부르지 않음 · 풀리면 플랫폼이 이어서 깨움) */
  waitForTeam?(a: { team?: string; until?: 'done' | 'pr_merged'; pr?: number; reason?: string; cancel?: boolean }): string;
  /** 나누기 정책: 갈래마다 고칠 파일을 정하거나 나누지 않는 이유를 남긴다(정책을 켠 조직의 PM 만) */
  splitWork?(a: { reason: string; lanes?: { role_key: string; name: string; files: string[] }[]; shared?: string[] }): Promise<string>;
  /** 이미지 생성(Codex) — 켜진 팀만 */
  imageGenerate?(req: ImageRequest, by: string): Promise<string>;
}

/** 사람 승인으로 팀에 임시로 줄 수 있는 도구 */
export const GRANTABLE_TOOLS = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'] as const;
/** 승인된 도구 → 실제로 열어 줄 도구(Edit 는 MultiEdit 도 함께) */
export function expandGrant(tools: string[]): string[] {
  const out = new Set<string>();
  for (const t of tools) { if (!(GRANTABLE_TOOLS as readonly string[]).includes(t)) continue; out.add(t); if (t === 'Edit') out.add('MultiEdit'); }
  return [...out];
}

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

export const IMAGE_TOOL_DESC = `이미지를 생성해 팀 작업 폴더에 PNG 로 저장한다(이 맥의 Codex · ChatGPT 구독). 한 장에 30초~2분 걸리고 동시에 하나씩 처리한다.
- prompt: 무엇을 그릴지 구체적으로(스타일·색·구도·용도). 영어가 더 잘 맞는다.
- out_dir: 팀 작업 폴더 기준 상대 경로(예: Assets/Art/Inbox/icon_ore). 폴더 밖은 거부.
- reference_images: 일관성을 위한 참조(작업 폴더 안 경로, 최대 4장). 같은 시리즈는 이전 결과를 참조로 넣어라.
- 결과로 저장 경로·크기·투명 여부가 온다. 확인은 Read 로 이미지를 열어 본다. 하루 상한·호출당 상한이 있으니 꼭 필요한 장수만.`;

/** 이미지 도구 하나(PM 세션·독립 세션 팀원 공용) */
export function imageTool(gen: (req: ImageRequest) => Promise<string>) {
  return T('image_generate', IMAGE_TOOL_DESC, {
    prompt: z.string().min(3).max(4000),
    out_dir: z.string().min(1).max(300).describe('팀 작업 폴더 기준 상대 경로'),
    filename: z.string().max(100).optional().describe('저장 이름(확장자 없이 또는 .png). 여러 장이면 _1, _2 가 붙는다'),
    size: z.enum(IMAGE_SIZES).optional().describe('기본 auto'),
    n: z.number().int().min(1).max(8).optional().describe('장수(기본 1, 설정의 호출당 상한까지)'),
    background: z.enum(['transparent', 'opaque']).optional(),
    reference_images: z.array(z.string()).max(4).optional().describe('작업 폴더 안 참조 이미지 경로'),
  }, async (a) => text(await gen(a as ImageRequest)));
}

/** 독립 세션 팀원용: 이미지 도구만 있는 MCP 서버 */
export function imageMcpServer(gen: (req: ImageRequest) => Promise<string>) {
  return createSdkMcpServer({ name: 'hivelane', version: VERSION, tools: [imageTool(gen)] });
}

export const EXPAND_TOOL_DESC = '일이 한 명으로는 안 될 만큼 커졌을 때(파일이 겹치지 않는 큰 갈래가 둘 이상·위험 영역(운영·결제·DB 마이그레이션·인프라·보안)에 닿음·다른 역할이 꼭 필요) 총괄에게 팀 확장을 요청한다. 승인되면 같은 팀·같은 작업 폴더에 PM·QA 등이 붙고, 지금까지의 작업과 맥락은 PM(지금 이 세션)이 이어받는다. 호출한 뒤 지금 단계를 정리하고 턴을 끝내라.';

/** PM 세션에 붙이는 인프로세스 MCP 서버(이름 hivelane). */
export function teamMcpServer(impl: TeamTools, opts: { sessionRoles: { key: string; name: string }[]; readableTeams: boolean; approval?: boolean; image?: boolean; split?: boolean }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- SDK 가 도구 배열을 any 스키마로 받는다
  const tools: SdkMcpToolDefinition<any>[] = [
    T('set_plan', '할 일 목록(완료 기준 포함)과 단계별 AI 예상 분을 정한다. 기존 목록을 바꾼다. 모든 단계에 AI 예상 분이 있어야 한다(est_min 또는 할 일 글의 「~N분」, 없으면 거절). 예상은 사람 작업일이 아니라 AI 가 실제로 일하는 분이다.', {
      items: z.array(z.string()).min(1).describe('할 일. 완료 기준이 보이게 쓴다'),
      est_min: z.array(z.number().min(0).max(1440)).optional().describe('items 와 같은 순서의 단계별 AI 예상 분(예: [3, 12, 5])'),
      todos: z.array(z.array(z.number().int())).optional().describe('items 와 같은 순서로, 그 단계가 처리하는 할 일 번호(지시 끝의 「[할 일] #12 …」). 예: [[12], [12, 15], []]'),
      todo_skip: z.array(z.object({ id: z.number().int(), reason: z.string().min(3).max(300) })).max(20).optional().describe('받은 할 일 가운데 이 계획에 넣지 않는 것과 이유(이미 끝냄·범위 밖 등)'),
    }, async (a) => text(impl.setPlan(a.items, a.est_min, a.todos, a.todo_skip))),
    ...(impl.todoDone ? [T('todo_done', '받은 할 일이 여러 개일 때 하나를 완전히 끝냈다고(시험·커밋까지) 표시한다. 화면에 바로 보이고, 커밋하지 않은 변경이 없으면 다음 할 일이 이어서 올 수 있다. 마지막 것이면 이것 말고 report 를 쓴다', { id: z.number().int().positive().describe('할 일 번호'), result: z.string().min(3).max(500).describe('결과 한 줄') }, async (a) => text(await impl.todoDone!(a.id, a.result)))] : []),
    ...(impl.recordDecision ? [T('record_decision', '지시에 없던 것을 스스로 정했거나 범위 밖 결함을 찾았을 때 사용자 「할 일」 화면에 올린다. kind self 는 넷 중 하나일 때만: visible 사용자 눈에 보이는 동작·문구·제한값이 달라짐 · differs 지시·시안과 다르게 했거나 범위를 줄이거나 미룸 · risk 돈·데이터·외부 서비스에 닿거나 되돌리기 어려움 · rule 앞으로 계속 쓸 규칙. 변수 이름·구현·시험 방법은 올리지 않는다. 답을 기다리지 않고 계속 일한다(답이 있어야 하면 ask_human)', {
      title: z.string().min(4).max(200).describe('무엇을 정했는지 사용자가 알아볼 한 줄'), kind: z.enum(['self', 'defect']).default('self'), basis: z.enum(['visible', 'differs', 'risk', 'rule']).optional(), why: z.string().min(3).max(500).describe('그렇게 정한 이유(결함이면 어떤 문제인지)'),
    }, async (a) => text(impl.recordDecision!(a)))] : []),
    ...(impl.reportProgress ? [T('report_progress', '긴 단계 중간·단계 경계에서 진행률을 보정한다(화면의 진행 바). 줄어들지 않고, 끝나기 전엔 99% 까지만 반영된다.', {
      percent: z.number().min(0).max(100).describe('전체 진행률 0~100'), doing: z.string().min(2).max(200).describe('지금 하는 일 한 줄'),
    }, async (a) => text(impl.reportProgress!(a.percent, a.doing)))] : []),
    T('check_item', '할 일 하나를 끝냄/안 끝냄으로 표시한다.', { index: z.number().int().min(0).describe('0부터 시작하는 번호'), done: z.boolean().default(true) }, async (a) => text(impl.checkItem(a.index, a.done))),
    T('set_stage', '팀의 현재 단계를 표시한다. 0=기획 1=구현 2=검사 3=보고', { stage: z.number().int().min(0).max(3) }, async (a) => text(impl.setStage(a.stage))),
    T('ask_human', '사람의 결정이 필요할 때 질문을 올린다. 호출한 뒤에는 바로 턴을 끝내라. 답은 다음 메시지로 온다.', {
      question: z.string().min(3), options: z.array(z.string()).max(5).default([]).describe('고를 수 있는 답(선택). 자유 답도 가능'),
      browser: z.boolean().optional().describe('사람이 이 조직 브라우저 창에서 직접 해야 하는 일(로그인·2단계 인증·캡차)일 때만 true. 지금 보던 탭이 맥에 뜬다. 결정·승인 질문에는 쓰지 않는다'),
      done_url: z.string().url().max(2000).optional().describe('browser: true 일 때, 끝나면 닿는 주소(예: https://admin.example.com/home). 닿으면 답을 기다리지 않고 이어서 한다. 확실할 때만'),
    }, async (a) => text(await impl.askHuman(a.question, a.options, a.browser ? { doneUrl: a.done_url } : undefined))),
    ...(opts.approval ? [T('request_approval', '운영 DB·배포·인프라·작업 폴더 밖 쓰기처럼 사람 승인이 필요한 명령을 요청한다. 호출한 뒤 바로 턴을 끝내라. 승인되면 같은 명령을 그대로 실행한다.', {
      command: z.string().min(2).describe('실행할 명령 그대로(한 글자도 바꾸지 않는다)'), reason: z.string().min(3).describe('왜 필요한지, 무엇이 바뀌는지, 되돌리는 방법'),
      money: z.boolean().optional().describe('이 명령이 실제로 돈을 나가게 하면(결제·구매·환불·유료 플랜·광고비) true. 스크립트처럼 겉으로 알 수 없는 실행도 사람에게 간다. 시험용·읽기면 쓰지 않는다'),
    }, async (a) => text(impl.requestApproval(a.command, a.reason, a.money)))] : []),
    T('request_tools', '이 팀에 없는 도구(Bash·파일 수정·웹 등)가 꼭 필요할 때 사람에게 임시 권한을 요청한다. 호출한 뒤 바로 턴을 끝내라. 승인되면 다음 메시지부터 팀 전체가 그 도구를 쓸 수 있다(업무가 끝나면 회수).', {
      tools: z.array(z.enum(GRANTABLE_TOOLS)).min(1).describe('필요한 도구'), reason: z.string().min(3).describe('왜 필요한지, 그 도구로 무엇을 할지(예: 어떤 명령을 실행할지)'),
    }, async (a) => text(impl.requestTools(a.tools, a.reason))),
    T('report', '업무를 끝낸다. 반드시 마지막에 호출한다.', {
      status: z.enum(['done', 'failed']), summary: z.string().min(5).describe('바뀐 파일, 검증 결과, 사람이 확인할 점'),
    }, async (a) => text(impl.report(a.status, a.summary))),
  ];
  if (opts.split && impl.splitWork) {
    tools.push(T('split_work', '나누기 정책: 구현을 맡기기 전에 갈래를 정한다. lanes 를 주면(둘 이상) 팀원마다 자기 갈래 파일만 고칠 수 있게 되고, 진행 중인 다른 팀과 겹치는지도 확인한다. lanes 없이 부르면 나누지 않는 이유를 남기거나 정해 둔 갈래를 푼다', {
      reason: z.string().min(3).max(500).describe('나누는(나누지 않는) 이유 한두 문장'),
      lanes: z.array(z.object({ role_key: z.string().describe('맡을 팀원 키(dev, dev2 …)'), name: z.string().min(1).max(60), files: z.array(z.string().min(1).max(300)).min(1).max(60).describe('이 갈래가 고칠 파일·폴더(작업 폴더 기준 상대 경로)') })).max(5).optional(),
      shared: z.array(z.string().min(1).max(300)).max(40).optional().describe('여러 갈래가 함께 쓰는 파일(공용 타입·마이그레이션·번역·패키지) — PM 만 고친다'),
    }, async (a) => text(await impl.splitWork!(a))));
  }
  if (impl.waitForTeam) {
    tools.push(T('wait_for_team', '다른 팀이 끝나거나 PR 이 병합되어야 이어서 할 수 있을 때 기다림을 등록한다. 사람에게 묻거나(ask_human) sleep·폴링하지 말고 이것을 쓴다. 등록한 뒤 지금 할 수 있는 일을 마저 하고 report 없이 턴을 끝내면, 조건이 풀릴 때 알려 주고 이어서 진행한다.', {
      team: z.string().max(200).optional().describe('기다릴 팀 id(tm-…) 또는 이름. PR 번호만 알면 비워도 된다'),
      until: z.enum(['done', 'pr_merged']).optional().describe('done = 그 팀의 완료 보고(기본) · pr_merged = PR 병합(pr 을 주면 그 PR, 없으면 그 팀이 만드는 PR)'),
      pr: z.number().int().min(1).optional().describe('같은 저장소의 PR 번호'), reason: z.string().max(1000).optional().describe('왜 기다리는지·풀리면 이어서 할 일'),
      cancel: z.boolean().optional().describe('true 면 등록한 기다림을 모두 취소'),
    }, async (a) => text(impl.waitForTeam!(a))));
  }
  if (opts.sessionRoles.length) {
    tools.push(T('delegate', `독립 세션 팀원에게 일을 맡기고 결과를 받는다. 이 팀원들은 이전에 맡긴 일을 기억한다: ${opts.sessionRoles.map((r) => `${r.key}(${r.name})`).join(', ')}`, {
      role_key: z.enum(opts.sessionRoles.map((r) => r.key) as [string, ...string[]]), instruction: z.string().min(5),
    }, async (a) => text(await impl.delegate(a.role_key, a.instruction))));
  }
  if (opts.readableTeams) {
    tools.push(T('read_team_records', '허용된 다른 팀의 최근 기록(요약·바뀐 파일·대화)을 읽는다.', { team_id: z.string(), query: z.string().default('') }, async (a) => text(impl.readTeamRecords(a.team_id, a.query))));
  }
  if (opts.image && impl.imageGenerate) tools.push(imageTool((req) => impl.imageGenerate!(req, 'PM')));
  if (impl.requestExpand) {
    tools.push(T('request_expand', EXPAND_TOOL_DESC, {
      reason: z.string().min(5).max(2000).describe('왜 커졌는지(무엇을 알게 됐는지)와 지금까지 한 일'),
      members: z.array(z.object({ role: z.string().min(1).max(40), count: z.number().int().min(1).max(5).optional() })).max(8).default([]).describe('제안 구성(역할 키, 예: [{role:"pm"},{role:"dev"},{role:"qa"}]). 1인 팀이 비우면 PM+개발+QA, 여러 명인 팀은 더한 뒤의 전체 구성을 적는다'),
    }, async (a) => text(impl.requestExpand!(a.reason, a.members))));
  }
  return createSdkMcpServer({ name: 'hivelane', version: VERSION, tools });
}

export const IMAGE_TOOL_NAME = 'mcp__hivelane__image_generate';

export function teamToolNames(sessionRoles: boolean, readable: boolean, approval = false, image = false, split = false): string[] {
  const n = ['set_plan', 'record_decision', 'todo_done', 'report_progress', 'check_item', 'set_stage', 'ask_human', 'request_tools', 'report', 'wait_for_team', 'request_expand'];
  if (sessionRoles) n.push('delegate');
  if (readable) n.push('read_team_records');
  if (approval) n.push('request_approval');
  if (image) n.push('image_generate');
  if (split) n.push('split_work');
  return n.map((x) => `mcp__hivelane__${x}`);
}
