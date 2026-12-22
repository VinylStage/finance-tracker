# 0011: MCP 서버는 로컬 HTTP API 를 거치는 stdio 브리지로 둔다 — 읽기 전용이 기본이다

관련: #739(이 결정의 계기), 조사 `docs/research/MCP_RESEARCH_2026-09.md`(#754), 툴 이슈 #740~#750(M18), 감사 ADR 0007, 프리뷰 ADR 0008

## Context and Problem Statement

이 앱의 기능은 전부 화면으로만 쓸 수 있다. Claude Desktop 같은 LLM 클라이언트에서
가계부를 조회하고 시나리오를 넣어 보려면 MCP 서버가 필요하다.

그런데 코드에는 MCP 를 붙이면 **조용히 깨지는 전제**가 있다.

1. `src/utils/auditContext.js` 는 단일 프로세스·단일 커넥션 전제로 `_audit_context` 단일 행을
   쓴다. 다른 프로세스가 DB 를 열고 쓰면 트리거가 엉뚱한 actor·action_id 를 읽는다.
   파생 거래 잠금(`origin != 'manual'`)도 라우트에 있어서, DB 를 직접 쓰면 우회된다.
2. 실행취소(`src/services/undo.js`)는 `actor='user'` 그룹만 되돌린다.
3. `src/utils/csrfGuard.js` 는 브라우저 신호(`Sec-Fetch-Site`·`Origin`)가 없는 요청을 통과시킨다.
4. `GET /api/transactions` 는 `t.*` 를 내보낸다. 카드 승인번호(`approval_number`)가 들어 있다.
   LLM 대화는 이 앱의 신뢰 경계(로컬 기기) 밖으로 나간다.
5. 앱은 사용자가 켤 때만 떠 있다(#279). 서버를 켜면 반복거래 따라잡기가 실DB 에 거래를 만든다.

툴 이슈(#740~#750)가 각자 이 문제를 풀면 제각각이 된다. 공통 결정을 여기서 한 번 낸다.

## Decision Drivers

- 감사·잠금·검증은 **이미 라우트에 있다.** 두 번째 경로를 만들지 않는다
- 실거래 DB 다. 2,212건 유실 사고가 있었다(CLAUDE.md). AI 가 쓴 것도 되돌릴 수 있어야 한다
- 비교 사례(YNAB·Actual·Monarch·Copilot·ChatGPT Finances)는 전부 **읽기 전용에서 출발**했다
- 신뢰 경계 밖으로 나가는 필드는 **고른 것만** 나간다. 빼는 목록이 아니라 넣는 목록
- 새 의존성은 하나만: `@modelcontextprotocol/sdk`(MIT)

## Considered Options

### A. stdio 브리지 → 로컬 HTTP API (채택)

    Claude Desktop ──stdio──▶ mcp/ 브리지 (별도 node 프로세스, SDK)
                                   │  fetch http://127.0.0.1:$FT_PORT/api/...
                                   ▼
                              Express (기존) ──▶ SQLite

- 기존 라우트의 검증·잠금·감사·프리뷰(ADR 0008)를 그대로 탄다
- DB 커넥션은 여전히 하나다. 전제 1 이 깨지지 않는다
- 브리지는 상태가 없다. 꺼도 데이터에 영향이 없다

### B. Express 안에 Streamable HTTP `/mcp` 엔드포인트

프로세스 하나로 끝난다. 그러나 HTTP 로 MCP 를 받으면 바인딩·Origin 검증·인증을
새로 설계해야 한다. 이 앱은 인증이 없다(ADR 0005). 노출 면이 늘어나는 것에 비해
얻는 것이 «프로세스 하나 덜 띄움» 뿐이다. 기각.

### C. MCP 프로세스가 SQLite 를 직접 연다

전제 1 을 깬다. 감사 actor 가 섞이고 파생 거래 잠금을 우회한다. 기각.

## Decision Outcome

**A 를 채택한다.** 세부는 아래와 같다.

| 항목 | 결정 |
|---|---|
| 위치 | 저장소 안 `mcp/` 디렉터리. 진입점 `mcp/server.js`, 실행 `node mcp/server.js` |
| 의존성 | `@modelcontextprotocol/sdk` 를 루트 `dependencies` 에 정확한 버전으로 고정(1.32.2, 2026-12 기준) |
| 연결 대상 | `FT_BASE_URL`(기본 `http://127.0.0.1:3000`). 호스트가 루프백이 아니면 기동을 거부한다 |
| DB 접근 | 브리지 코드는 `better-sqlite3` 와 `src/db` 를 import 하지 않는다. 테스트로 잠근다 |
| 쓰기 게이트 | 기본 읽기 전용. `FT_MCP_WRITE=1` 일 때만 쓰기 툴을 `tools/list` 에 **올린다**. 꺼져 있으면 목록에 아예 없다(호출 거부가 아니라 존재 자체를 숨긴다) |
| 대량 변경 | 쓰기 툴 중 여러 행을 바꾸는 것은 ADR 0008 대로 프리뷰 툴과 실행 툴을 나눈다. 실행 툴은 프리뷰가 돌려준 토큰을 받아야 돈다 |
| 툴 annotation | 모든 툴에 `readOnlyHint`·`destructiveHint`·`idempotentHint` 를 단다 |
| 감사 actor | 브리지는 모든 요청에 `X-FT-Actor: mcp` 를 붙인다. `auditContext` 는 이 헤더가 있고 요청이 루프백에서 왔을 때만 `actor='mcp'` 로 기록한다 |
| 실행취소 | `undo.js` 의 후보를 `actor IN ('user','mcp')` 로 넓힌다. AI 가 잘못 쓴 것을 화면의 «되돌리기» 로 되돌릴 수 있어야 한다. 시스템 작업(`system`)은 계속 제외 |
| 응답 투영 | MCP 응답은 툴마다 **필드 화이트리스트**로 만든다. `approval_number` 는 어떤 툴도 내보내지 않는다. `memo` 는 `FT_MCP_MEMO=1` 일 때만 |
| 금액 표기 | 원 단위 정수와 `formatted`(예: `"1,234,000원"`) 를 같이 낸다 |
| 추정치 | 추정 계산(전망·혜택)은 `estimated: true` 와 전제 목록을 싣는다 |
| 서버 꺼짐 | 브리지가 `GET /api/health` 실패 시 «앱이 꺼져 있다. `npm start` 로 켜라» 를 툴 에러로 돌려준다. 브리지가 서버를 **자동으로 켜지 않는다** — 켜면 반복거래 따라잡기가 사용자 모르게 실DB 에 쓴다 |
| 신선도 | 조회 응답에 `asOf`(서버 시각)와 데이터 범위(`dataRange.from/to`)를 싣는다 |

### CSRF 가드는 바꾸지 않는다

브리지는 브라우저가 아니므로 `Sec-Fetch-Site`·`Origin` 없이 온다. 지금 가드는 이것을
통과시킨다. 이 폴백의 전제(«훔칠 자격증명이 없다», ARCHITECTURE.md)는 MCP 가 붙어도
그대로다. 브리지도 같은 기기의 루프백에서만 온다. 이번 결정에서 가드는 손대지 않는다.

## Consequences

좋은 점

- 감사·잠금·검증·프리뷰가 한 경로에만 있다. MCP 툴이 늘어도 규칙이 갈라지지 않는다
- AI 의 쓰기가 감사 로그에 `mcp` 로 구분되어 남고, 화면에서 되돌릴 수 있다
- 기본값이 읽기 전용이라 설정만 하고 잊어도 데이터가 바뀌지 않는다

나쁜 점

- 앱 서버가 떠 있어야 MCP 가 동작한다. 서버를 켜는 것은 사용자(또는 사용자가 지시한 세션)의 일이다
- 프로세스가 둘이다(서버 + 브리지). 브리지는 Claude Desktop 이 띄우고 끈다
- `undo.js` 후보를 넓히면, 사용자가 화면에서 한 작업보다 MCP 쓰기가 더 최근이면 «되돌리기» 가 MCP 쓰기를 먼저 되돌린다. 화면의 되돌리기 안내에 actor 를 보여 준다(#300 의 표시를 확장)

## 범위 밖

- 원격 MCP(HTTP 노출) — 이 앱은 인증이 없다. 다시 열려면 ADR 0005 부터 다시 본다
- 알림형 기능 — MCP 는 먼저 말을 걸 수 없다. 점검형 툴로만 만든다(#750)
- 실DB 와 분리된 시나리오 DB — 지금은 `DB_PATH` 로 사본 서버를 하나 더 띄우는 운영 방식으로 충분하다. 툴로 만들지는 별도 이슈에서 정한다
