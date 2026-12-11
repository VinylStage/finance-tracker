# finance-tracker 작업 규칙

## 세션 첫 스텝 — 실거래 DB 백업

**새 작업 세션을 시작하면 코드를 읽거나 고치기 전에 `data/finance.db` 백업부터 뜬다.**

```bash
sqlite3 data/finance.db ".backup 'data/backups/finance_$(date +%Y%m%d_%H%M%S)_<라벨>.db.bak'"
```

- 명명: `finance_YYYYMMDD_HHMMSS[_라벨].db.bak`
- **`cp` 를 쓰지 않는다.** WAL 이 붙어 있으면 불완전한 스냅샷이 된다. `.backup` 은 WAL 을 반영한 일관 스냅샷을 만든다 (결과 파일의 `-wal` 이 0바이트인 것이 근거)
- 뜬 뒤 `PRAGMA integrity_check` 와 주요 테이블 행수를 원본과 대조해 검증한다
- **이미 백업이 있어도 세션 시작 시점 기준으로 새로 뜬다.** 직전 백업 이후 앱에서 데이터가 더 들어왔을 수 있다
- 실거래 데이터를 고치는 작업이면 라벨을 붙인다 (`_pre-installment-revert` 등)

백업 전에는 DB 에 쓰는 작업을 하지 않는다.

## 공개 저장소 — 개인정보

이 저장소는 **공개**다. 실제 가계부 데이터(금액·잔액·급여·대출·카드·상품명·가맹점·메모·승인번호)는
코드·테스트·픽스처·문서·커밋·이슈·PR 본문과 코멘트 어디에도 넣지 않는다.

- 테스트와 예시는 합성 데이터만 쓴다(`테스트 마통 1,000,000원` 같은 값)
- 실데이터로 확인한 결과는 PR·이슈에 pass/fail 과 건수만 적는다. 숫자는 남기지 않는다
- 머지 전에 diff 와 PR 본문에 실데이터 숫자·이름이 없는지 검색한다
- `data/` 는 `.gitignore` 로 빠진다. 그 밖의 경로에 DB·엑셀·명세서를 두지 않는다

## 실거래 DB 취급

`data/finance.db` 는 **실제 가계부 데이터**다. 테스트 대상이 아니다.

- 파괴적 동작(전체 삭제, overwrite import, 마이그레이션) 검증은 `:memory:` 또는 스크래치 복사본에서만 한다
- 조회만 하더라도 WAL 이 붙은 상태에서 외부 도구로 열면 체크포인트가 발생할 수 있다. 원본을 건드리면 안 되는 상황이면 `db`·`-wal`·`-shm` 셋을 복사해 사본에 쿼리한다
- 과거 실거래 2,212건이 유실된 사고가 있었다. 이 규칙은 판단 대상이 아니라 하드룰이다

## 테스트

```bash
npm test
```

Node 내장 러너(`node --test`). 각 테스트가 `mkdtemp` 로 임시 DB 를 만들고 `DB_PATH` 로 주입하므로 실거래 DB 에 닿지 않는다. 새 테스트를 쓸 때도 이 방식을 따른다.

커버리지 게이트는 `npm run test:coverage` (lines 80 / branches 75 / functions 85 / statements 80).

**커버리지 순위로 파일을 고르기 전에 `docs/COVERAGE_FLOOR.md` 를 본다.** 거기 적힌
자리는 도달 불가로 판정이 끝난 것이라 아무리 테스트를 써도 숫자가 안 움직인다
(`hooks/usePeriod.js` 는 테스트를 0건 → 11건으로 올렸는데 분기 50% 가 그대로였다).
성과는 커버리지 증가가 아니라 **죽인 돌연변이 수**로 본다.

### 테스트 상한은 60초다 (#602)

`--test-timeout=60000`. **node 의 기본값은 무한이라 매달린 테스트가 영영 안 끝난다.**
실제로 19분 매달린 적이 있다 — 테스트가 띄운 서버가 안 죽어서 러너를 붙잡았다.

값의 근거: 가장 느린 테스트가 886ms, 전체 스위트가 5.4초다. 60초면 68배 여유라
CI 러너가 훨씬 느려도 정상 테스트를 끊지 않는다. 조이는 값이 아니라 **무한을
없애는 값**이다.

서버를 띄우는 테스트는 `try`/`finally` 로 감싸 **단언이 던져도 죽인다.** 안 그러면
살아남은 자식이 러너를 붙잡아 이 상한까지 기다리게 된다.

## 마이그레이션 번호

**새 마이그레이션 번호는 모든 원격 브랜치를 확인하고 딴다.**

```bash
git fetch origin && git ls-remote --heads origin | ... # 또는 각 브랜치의 migrations/ 확인
```

`develop` 만 보면 동시 진행 중인 다른 브랜치가 같은 번호를 쓴다. 이 저장소에서
실제로 3번 겪었다. 머지 순서에 따라 한쪽 마이그레이션이 조용히 건너뛰어진다.

`rebuildAuditTriggers` 는 **부르지 않는다.** 예전에는 표를 만든 마이그레이션이 각자
불렀지만, #346(PR #356)이 그 책임을 `runMigrations()` 로 옮겼다
(`src/db/migrate.js`). 지금 부르면 중복이다.

## 브랜치

**브랜치는 항상 `origin/develop` 에서 딴다.**

이 저장소는 스쿼시 머지를 쓴다. 선행 이슈 브랜치를 베이스로 삼으면 원본 커밋이 남아 develop 과 중복 충돌이 난다 (PR #294 에서 실제로 발생).

develop 대상 PR 은 에이전트가 머지한다(소유자 결정, 2026-12-11). 묻지 않는다. 조건은 CI 가 전부 초록이고,
실데이터 확인이 필요한 변경이면 사본 DB 로 확인을 마친 것이다. 스쿼시 머지 커밋 메시지는 `Closes #N` 처럼 직접 적는다.
`main` 릴리즈 PR 은 지금처럼 소유자가 머지한다. 머지 후 브랜치는 로컬·원격 모두 삭제한다.

## 문서 변경 승인 게이트

다음 경로의 문서는 confirm-chain 승인 없이는 커밋되지 않는다 (`.confirm-chain-paths`).

```
docs/audit/*
docs/design/*
docs/decisions/*
```

승인은 **사람이 한다.** 에이전트가 `--resume approve` 를 대신 실행하지 않는다. 제출까지만 하고 승인을 기다린다.

## 데이터를 고치는 기능

기존 데이터를 대량으로 바꾸는 동작(재생성·재매핑·재분류)은 **프리뷰 → 확인 → 실행** 2단계를 거친다. 프리뷰 단계는 DB 를 바꾸지 않는다.

한 건씩 하는 일반 CRUD 는 해당하지 않는다. 다만 되돌릴 수 없는 동작에는 확인을 받는다.

## Work records (zero loss)

Owner rule, 2026-12-07: work records must survive session compaction with zero loss.

- Since 2026-12-10 (studio-devops #25): right after opening, merging or closing a PR, pushing to a default branch, opening or closing an issue, making a decision or spending money, append one line to your thread's own log `worklog/log/<thread-slug>.md` (`/mnt/project-files/worklog/log/`). Line: `- [<category>] YYYY-MM-DD HH:MM | <repo> | <#N / issue #N / push <sha7> / -> | <state> | <one-sentence summary>` (KST, no links). Category tags: `[laundromat]` `[teaser]` `[spectrum]` `[admin:studio]` `[admin:laundromat]` `[osmu]` `[misc]`. Only your thread writes that file. Append only. Do not wait for the end of the session.
- Do not write to `worklog/WORKLOG.md`. Only the coordinator writes it, consolidating thread logs at `작업끝!`. The coordinator also syncs the lines into per-category files on the user's PC (`laundromat-manage\worklog\`) whenever the PC is connected. GitHub issues stay the primary record; the logs index them.
- Keep state and next step in the thread status file `worklog/threads/<thread-slug>.md` (same slug). A Remote Control (PC) session cannot reach the shared folder: the cloud thread that started it writes its lines.
- Studio-wide rules: [studio-devops `RULES.md`](https://github.com/Studio-Sacrum-Impietatis/studio-devops/blob/main/RULES.md) §1-1.
