/**
 * 서버 → 화면 데이터 모양 버전. 서버가 보내는 상태·대화·행동 데이터의 모양을 바꾸면 올린다
 * (tests/apiCompat.test.ts 가 shared/types.ts 의 해당 선언이 바뀌었는데 올리지 않으면 실패한다).
 * 화면은 자기 버전보다 낮은 서버를 만나면 「서버 재시작 필요」를 띄우고 새 모양이 필요한 기능을 끈다.
 *
 * 1 = 이 값을 보내기 전의 서버(필드 없음)
 * 2 = 총괄 행동 카드(PoActivity.steps/total · ChatView.activity) — 3e0ec37
 * 3 = AI 실행 파일 상태(StateSnapshot.binaries · 맥 앱 지연 내려받기)
 * 4 = 행동 제목·원문·오류(TurnStep.title/detail/err)
 * 5 = 슈퍼 권한 「운영 서버 터미널 실행 자동」(superByOrg.autoProdTerminal) · 터미널 실행 허락 카드(mcpApprovals service 'terminal')
 * 6 = 총괄 대기열(poByOrg.queue · 지금 반영·먼저 처리)
 * 7 = 감시(poByOrg.watches · watch 도구 · terminal_run detach)
 * 8 = 조건부 자동 종료(TeamView.finishCondition)
 * 9 = 비용 표시 설정(Settings.showCost)
 * 10 = 슈퍼 권한 만료 임박 알림(superByOrg.warnSoon)
 * 11 = 작업 중 변경(TeamView.wip) · 시간 분해(TeamDetail.spent · TimeSpent)
 * 12 = 역할 조립(StateSnapshot.roleCatalog · ProposalView.size/reason/risk · TeamView.compose_reason · TemplateRole.role/cap/note · Settings.maxTeamMembers)
 * 13 = 작업 종류·도중 확장(ProposalView.work_type/expand_team_id · TeamView.work_type)
 * 14 = 지금 상태 신호(PoActivity.phase · TeamView.busy_phase · AgentPhase)
 * 15 = 조직 운영 시간(StateSnapshot.hoursByOrg · TeamView.hours)
 * 16 = 직속 팀 구성 바꾸기(TeamView.members/members_pending · TeamDetail.former)
 * 17 = 다른 팀 기다림(TeamView.waiting_on · ProposalView.after · pause_kind deps)
 * 18 = 나누기 정책(StateSnapshot.splitByOrg · ProposalView.split · TeamView.split)
 * 19 = 뒤에서 도는 작업(poByOrg.background · TeamView.background)
 * 20 = 휴대폰 AI 계정(acctUsage.loginWaiting/expiresAt · 원격 로그인·계정 순서)
 * 21 = 로그인 풀림 멈춤(acctUsage.blockedAt · pause_kind login)
 * 22 = 사람이 브라우저 창에서 할 일(TeamView.question.browser)
 * 23 = 원격에서 슈퍼 권한 켜기(GET /api/orgs/:id/super)
 * 24 = 원격 서버 재시작(StateSnapshot.restart · GET /api/restart · pause_kind restart)
 * 25 = 배운 것 수를 조직마다(StateSnapshot.knowledge · 전체 합 knowledgeCount 없앰)
 * 26 = 할 일(StateSnapshot.todosByOrg · GET /api/todos)
 * 27 = 큰 일(대폭 수정·새 기능)은 1인 + 끝에 독립 검토 1회(제안 카드 표시 · 데이터 모양은 그대로)
 * 28 = 할 일의 지금 상태(TodoView.prod_left · now)
 * 29 = 바뀐 파일은 앞 500개(TeamDetail.files_total) · 벡터 대상 수(SearchStatusView.targets) · 보내기 열쇠(x-hivelane-key) · 바쁨 503(check_busy)
 */
export const API_VERSION = 29;
