# API 문서

## 공통 규칙

- **경로의 `:id`** (#734): 비카드 라우터(categories · payment-methods · installments · revolving · debts · savings · recurring-rules · transactions)는 `:id`(debts 는 `:repaymentId` 도)가 1 이상의 정수가 아니면 **400** `{ "error": "id 는 1 이상의 정수여야 합니다." }`. 형식이 맞는데 없는 자원은 **404**. 카드 계열 라우터는 M8 소유라 아직 이 규칙 밖이다
- **목록의 `limit` · `offset`** (`/api/transactions`, `/api/audit/log`): 정수가 아니면 **400** `{ "error": "limit·offset 은 정수여야 합니다." }`(예전에는 `12abc` 를 12 로 읽었다). 범위는 잘라 주고, `limit=0` 은 기본값이다

## cashflow.js

### GET /api/cashflow
- **Description**: Retrieve cash flow data with optional granularity (daily, weekly, monthly, yearly)
- **Query Parameters**:
  - `granularity` (optional): String. Values: 'daily', 'weekly', 'monthly' (default), 'yearly'
- **Response Schema**:
  ```json
  {
    "granularity": "string",
    "data": [
      {
        "period": "string",
        "income": "number",
        "expense": "number",
        "balance": "number"
      }
    ],
    "comparison": {
      "current": {
        "period": "string",
        "income": "number",
        "expense": "number",
        "balance": "number"
      },
      "previous": {
        "period": "string",
        "income": "number",
        "expense": "number",
        "balance": "number"
      }
    }
  }
  ```
- **Error Cases**:
  - 500: Internal server error (if query fails)

## categories.js

### GET /api/categories
- **Description**: Retrieve all active categories
- **Response Schema**:
  ```json
  [
    {
      "id": "number",
      "major_type": "string",
      "name": "string",
      "monthly_budget": "number",
      "is_active": "number"
    }
  ]
  ```

### POST /api/categories
- **Description**: Create a new category
- **Request Body**:
  ```json
  {
    "major_type": "string",
    "name": "string",
    "monthly_budget": "number"
  }
  ```
- **Response Schema**:
  ```json
  {
    "id": "number"
  }
  ```
- **Error Cases**:
  - 500: Internal server error (if insert fails)

### PUT /api/categories/:id
- **Description**: Update an existing category
- **Request Body**:
  ```json
  {
    "major_type": "string",
    "name": "string",
    "monthly_budget": "number",
    "is_active": "number"
  }
  ```
- **Response Schema**:
  ```json
  {
    "ok": "boolean"
  }
  ```

### GET /api/categories/:id/delete-preview
- **동작**: 끄기 전에 이 항목을 쓰는 활성 반복규칙 수(`active_rules`)와 거래 수(`transactions`)를 준다(#677)
- **응답**: `{ id, active_rules, transactions }` · 404 없는 항목

### DELETE /api/categories/:id
- **Description**: Deactivate a category by ID
- **Query**: `stopRules=1`(선택) — 이 항목을 쓰는 활성 반복규칙(`category_id`)도 함께 끈다(#677). 안 주면 그 규칙은 계속 거래를 만든다
- **Response Schema**:
  ```json
  {
    "ok": "boolean",
    "stopped_rules": "number"
  }
  ```
- **비활성 참조(#677)**: 꺼진 항목은 `POST /api/transactions` · `POST /api/recurring-rules` 에서 400 이다. 수정(PUT)은 그 값으로 **바꿀 때만** 400 이고, 옛 거래·규칙을 그대로 고치는 건 된다

## settings.js

### GET /api/settings
- **Description**: Retrieve application settings
- **Response Schema**:
  ```json
  {
    "initial_balance": "number",
    "monthly_income": "number"
  }
  ```

### PUT /api/settings
- **Description**: Update application settings
- **Request Body**:
  ```json
  {
    "initial_balance": "number",
    "monthly_income": "number"
  }
  ```
- **Response Schema**:
  ```json
  {
    "ok": "boolean"
  }
  ```
- **Error Cases**:
  - 500: Internal server error (if update fails)

## paymentMethods.js

### GET /api/payment-methods
- **Description**: Retrieve all active payment methods
- **Response Schema**:
  ```json
  [
    {
      "id": "number",
      "name": "string",
      "type": "string",
      "is_active": "number"
    }
  ]
  ```

### POST /api/payment-methods
- **Description**: Create a new payment method
- **Request Body**:
  ```json
  {
    "name": "string",
    "type": "string"
  }
  ```
- **Response Schema**:
  ```json
  {
    "id": "number"
  }
  ```
- **Error Cases**:
  - 500: Internal server error (if insert fails)

### PUT /api/payment-methods/:id
- **Description**: Update an existing payment method
- **Request Body**:
  ```json
  {
    "name": "string",
    "type": "string",
    "is_active": "number"
  }
  ```
- **Response Schema**:
  ```json
  {
    "ok": "boolean"
  }
  ```

### GET /api/payment-methods/:id/delete-preview
- **동작**: 끄기 전에 이 항목을 쓰는 활성 반복규칙 수(`active_rules`)와 거래 수(`transactions`)를 준다(#677)
- **응답**: `{ id, active_rules, transactions }` · 404 없는 항목

### DELETE /api/payment-methods/:id
- **Description**: Deactivate a payment method by ID
- **Query**: `stopRules=1`(선택) — 이 항목을 쓰는 활성 반복규칙(`payment_method_id`)도 함께 끈다(#677). 안 주면 그 규칙은 계속 거래를 만든다
- **Response Schema**:
  ```json
  {
    "ok": "boolean",
    "stopped_rules": "number"
  }
  ```
- **비활성 참조(#677)**: 꺼진 항목은 `POST /api/transactions` · `POST /api/recurring-rules` 에서 400 이다. 수정(PUT)은 그 값으로 **바꿀 때만** 400 이고, 옛 거래·규칙을 그대로 고치는 건 된다
## export.js

### GET /api/export/csv?from=YYYY-MM-DD&to=YYYY-MM-DD

- **쿼리 파라미터:**
  - `from` (선택): 시작 날짜 (YYYY-MM-DD 형식)
  - `to` (선택): 종료 날짜 (YYYY-MM-DD 형식)

- **응답 스키마:**
  - CSV 형식의 거래내역 데이터

- **에러 케이스:**
  - 500: 데이터베이스 오류

### GET /api/export/json?from=YYYY-MM-DD&to=YYYY-MM-DD

- **쿼리 파라미터:**
  - `from` (선택): 시작 날짜 (YYYY-MM-DD 형식)
  - `to` (선택): 종료 날짜 (YYYY-MM-DD 형식)

- **응답 스키마:**
  ```json
  {
    "schema_version": "number",
    "exported_at": "string",
    "range": {
      "from": "string | null",
      "to": "string | null"
    },
    "transactions": [
      {
        "id": "number",
        "date": "string",
        "category_id": "number",
        "amount": "number",
        "payment_method_id": "number",
        "memo": "string",
        "payment_style": "string",
        "merchant": "string"
      }
    ],
    "categories": [
      {
        "id": "number",
        "major_type": "string",
        "name": "string",
        "monthly_budget": "number",
        "is_active": "number"
      }
    ],
    "payment_methods": [
      {
        "id": "number",
        "name": "string",
        "type": "string",
        "is_active": "number"
      }
    ],
    "installments": [
      {
        "id": "number",
        "transaction_id": "number",
        "amount": "number",
        "total_installments": "number",
        "current_installment": "number",
        "payment_date": "string"
      }
    ],
    "revolving_history": [
      {
        "id": "number",
        "debt_id": "number",
        "date": "string",
        "amount": "number",
        "balance": "number"
      }
    ],
    "debts": [
      {
        "id": "number",
        "name": "string",
        "amount": "number",
        "interest_rate": "number",
        "start_date": "string",
        "end_date": "string",
        "is_active": "number"
      }
    ],
    "debt_interest_log": [
      {
        "id": "number",
        "debt_id": "number",
        "date": "string",
        "amount": "number"
      }
    ],
    "savings_products": [
      {
        "id": "number",
        "name": "string",
        "interest_rate": "number",
        "start_date": "string",
        "end_date": "string",
        "is_active": "number"
      }
    ]
  }
  ```

- **에러 케이스:**
  - 500: 데이터베이스 오류

### GET /api/export?format=csv|json&from=&to=

- **쿼리 파라미터:**
  - `format` (선택): `'csv'` 또는 `'json'`. 기본값은 `'json'`
  - `from` (선택): 시작 날짜 (YYYY-MM-DD 형식)
  - `to` (선택): 종료 날짜 (YYYY-MM-DD 형식)

- **응답 스키마:**
  - CSV 또는 JSON 형식의 데이터

- **에러 케이스:**
  - 500: 데이터베이스 오류
## installments.js

### GET /api/installments
- **요청 파라미터**:
  - `status` (query string, optional): 상태 필터링 (예: '진행중')
- **응답 스키마**:
  ```json
  {
    "data": [
      {
        "id": "integer",
        "purchase_date": "string",
        "merchant": "string",
        "total_amount": "number",
        "months": "integer",
        "monthly_amount": "number",
        "fee_per_month": "number",
        "payment_method_id": "integer",
        "start_billing_month": "string",
        "status": "string",
        "payment_method_name": "string",
        "remaining_months": "integer",
        "billed_months": "integer",
        "billing_ends_on": "string (YYYY-MM-DD)"
      }
    ],
    "this_month_total": "number"
  }
  ```
- **비고**: `status` 는 **저장된 컬럼이 아니라 조회 시점 계산값**이다(#205).
  `paid_off_on` 이 있고 그 날이 지났거나, `billing_ends_on`(시작월 + 개월수) 이
  지났으면 `완료`, 아니면 `진행중` 이다. `remaining_months`·`billed_months` 와 같은
  방식이다.

  `status` 질의 필터도 같은 계산값으로 거른다.

  예전에는 이 GET 이 만료된 행을 `완료` 로 UPDATE 하는 스윕을 돌렸다. 조회가
  데이터를 바꾸는 구조라 감사 로그에 사용자가 하지 않은 쓰기가 쌓였다 —
  **지금 이 GET 은 아무것도 쓰지 않는다.**
- **에러 케이스**:
  - 500: 서버 내부 오류

### POST /api/installments
- **요청 파라미터**:
  - `purchase_date` (body, required): 구매일자
  - `merchant` (body, required): 가맹점명
  - `total_amount` (body, required): 총액
  - `months` (body, required): 할부 개월수
  - `monthly_amount` (body, required): 월할부금액
  - `fee_per_month` (body, optional, default: 0): 월 수수료
  - `payment_method_id` (body, optional): 결제수단 ID
  - `start_billing_month` (body, required): 시작 청구월
- **응답 스키마**:
  ```json
  {
    "id": "integer",
    "ok": "boolean",
    "derived": { "created": "number" }
  }
  ```
- **비고**: 등록과 동시에 회차별 파생 거래가 만들어진다(#269). 지울 것이 없는
  신규 생성이므로 프리뷰를 요구하지 않는다. 몇 건이 생겼는지는 `derived.created` 로 알린다.
- **에러 케이스**:
  - 400: 필수 파라미터 누락 또는 months가 2개 미만
  - 500: 서버 내부 오류

### PUT /api/installments/:id
- **요청 파라미터**:
  - `id` (path parameter, required): 할부 ID
  - `purchase_date` (body, optional): 구매일자
  - `merchant` (body, optional): 가맹점명
  - `total_amount` (body, optional): 총액
  - `months` (body, optional): 할부 개월수
  - `monthly_amount` (body, optional): 월할부금액
  - `fee_per_month` (body, optional): 월 수수료
  - `payment_method_id` (body, optional): 결제수단 ID
  - `start_billing_month` (body, optional): 시작 청구월
  - `paid_off_on` (body, optional): 조기 완납일 `YYYY-MM-DD`
  - `status` (body, optional): 상태
  - `preview_token` (body, conditional): 회차에 영향을 주는 값을 고칠 때 **필수**
- **응답 스키마**:
  ```json
  {
    "ok": "boolean",
    "derived": { "deleted": "number", "created": "number" }
  }
  ```
- **비고**: 회차에 영향을 주는 필드(`total_amount`, `months`, `start_billing_month`,
  `payment_method_id`, `purchase_date`, `paid_off_on`, `fee_per_month`)를 고치면
  파생 거래가 전부 지워지고 다시 만들어진다. 그래서 그 경우에만 프리뷰 확인을
  요구한다(ADR 0008). 메모·상태처럼 회차와 무관한 수정은 토큰 없이 통과한다.
- **에러 케이스**:
  - 404: 할부 정보 없음
  - 409: 프리뷰 이후 원본이 바뀜 (`preview_stale: true`) — 다시 미리보고 저장해야 한다
  - 428: 프리뷰 없이 회차 변경 시도 (`preview_required: true`)
  - 500: 서버 내부 오류

### GET /api/installments/duplicates?days=14
할부 전환(B안)으로 생긴 **중복 의심 거래**. **읽기 전용 — DB 를 바꾸지 않는다.**

할부의 정본은 `installments` 행 하나이고 거래내역에는 청구 회차만 파생 거래로
나타난다(#269 B안). 그 전에 할부 구매를 직접 거래로 넣어 뒀으면 그게 중복이 된다.

**자동으로 지우지 않는다.** 이 저장소는 실거래 2,212건 유실 사고가 있었다.

- **요청 파라미터**: `days` (query, optional, 기본 14, 0~365) — 구매일과 며칠까지 떨어진 것을 볼 것인가
- **응답 스키마**:
  ```json
  {
    "data": [
      {
        "transaction": { "id": "number", "date": "string", "merchant": "string",
                         "amount": "number", "payment_style": "string",
                         "category_name": "string", "memo": "string | null" },
        "installment_id": "number | null",
        "installment_merchant": "string | null",
        "confidence": "exact | likely | review",
        "days_apart": "number | null",
        "matched_on": "total | monthly | null"
      }
    ],
    "total_amount": "number",
    "day_window": "number"
  }
  ```
- **확신도**:
  - `exact` — 등록된 할부와 가맹점·금액·날짜가 모두 맞음
  - `likely` — 가맹점·날짜는 맞고 금액이 **월납입액** 쪽
  - `review` — 할부로 적혀 있는데 연결될 할부 등록이 없음
- **비고**: 가맹점명을 정규화해 비교한다 — 실데이터에 같은 가게가 `예스이십사 주식회사`
  · `예스이십사(주)` · `예스이십사` 로 들어 있다. 파생 거래는 계산 결과라 후보가 아니다.
  "중복 아님" 으로 판단한 거래는 목록에서 빠진다.

### POST /api/installments/duplicates/preview
지울 대상을 확인한다. **DB 를 바꾸지 않는다.**

- **요청 파라미터**: `ids` (body, 거래 id 배열)
- **응답 스키마**:
  ```json
  {
    "data": {
      "rows": [{ "id": "number", "date": "string", "merchant": "string", "amount": "number" }],
      "locked": [ "파생 거래라 지울 수 없는 행" ],
      "missing": [ "없는 id" ],
      "total": "number",
      "fingerprint": "string | null"
    }
  }
  ```

### POST /api/installments/duplicates/resolve
사용자가 고른 것만 처리한다.

- **요청 파라미터**:
  - `delete_ids` (body, optional): 지울 거래. **`preview_token` 필수**
  - `keep_ids` (body, optional): 중복이 아니라고 판단한 거래. 다음부터 목록에서 빠진다
  - `preview_token` (body, `delete_ids` 가 있으면 required): 프리뷰의 `fingerprint`
- **응답 스키마**: `{ "ok": true, "deleted": "number", "kept": "number" }`
- **비고**: 지우는 것만이 판단이 아니다. 둘 다 남겨 두기로 했는데 목록이 계속 같은
  행을 보여주면 사용자는 결국 목록 자체를 무시하게 되고, 그러면 진짜 중복도 놓친다.
- **에러 케이스**:
  - 400: 파생 거래가 섞여 있음
  - 409: 프리뷰 이후 대상이 바뀜 (`preview_stale`)
  - 428: 프리뷰 없이 지우기 시도 (`preview_required`)

### GET /api/installments/duplicates/dismissed
"중복 아님" 으로 지나친 후보 목록.

- **응답 스키마**:
  ```
  { "data": [{ "transaction_id", "dismissed_at", "date", "merchant", "amount" }] }
  ```
- **비고**: `GET /api/installments/duplicates` 는 지나친 것을 **걸러내고** 목록에 안
  낸다. 그게 맞는 동작이지만, 그래서 실수로 지나친 것을 사용자가 다시 찾을 방법이
  없었다 — 서버에 `restore` 가 있는데 **목록이 없어 손이 닿지 않았다**(#445 §2).

  거래 정보(날짜·가맹점·금액)를 같이 낸다. 거래 id 만 주면 사용자가 무엇을
  지나쳤는지 판단할 수 없다.

### POST /api/installments/duplicates/restore
"중복 아님" 판단을 되돌린다. 다시 목록에 나온다.

- **요청 파라미터**: `ids` (body)
- **응답 스키마**: `{ "ok": true, "restored": "number" }`
- **비고**: 되돌릴 대상은 `GET /api/installments/duplicates/dismissed` 로 찾는다.

### POST /api/installments/:id/derived/preview
회차 재생성 미리보기. **DB 를 바꾸지 않는다.**

- **요청 파라미터**:
  - `id` (path parameter, required): 할부 ID
  - 본문에 PUT 과 같은 모양의 변경안을 넣는다. 비우면 현재 값 기준으로 계산한다
- **응답 스키마**:
  ```json
  {
    "data": {
      "installment_id": "integer",
      "policy_applied": { "policy_type": "string", "annual_rate": "number", "free_from_sequence": "number" },
      "delete_count": "number",
      "create_count": "number",
      "before_total": "number",
      "after_total": "number",
      "delta": "number",
      "rows_before": [{ "billing_month": "string", "sequence": "number", "amount": "number" }],
      "rows_after":  [{ "billing_month": "string", "sequence": "number", "amount": "number" }],
      "changed_months": [{ "billing_month": "string", "before": "number", "after": "number", "is_past": "boolean" }],
      "past_affected": [{ "billing_month": "string", "before": "number", "after": "number", "is_past": true }],
      "reversible": "backup",
      "fingerprint": "string"
    }
  }
  ```
- **비고**: `fingerprint` 를 PUT 또는 apply 의 `preview_token` 으로 넘긴다.
  프리뷰 이후 원본이나 기존 파생 거래가 바뀌면 지문이 달라져 실행이 거부된다.
  `policy_applied` 가 `null` 이면 등록된 카드 정책이 없어 `fee_per_month` 를 회차
  수수료로 쓴 것이다.
- **에러 케이스**:
  - 404: 할부 정보 없음
  - 500: 서버 내부 오류

### POST /api/installments/:id/derived/apply
할부 값은 그대로 두고 회차만 다시 만든다. 카드 정책을 새로 입력한 뒤 쓴다.

- **요청 파라미터**:
  - `id` (path parameter, required): 할부 ID
  - `preview_token` (body, required): 프리뷰가 준 `fingerprint`
- **응답 스키마**:
  ```json
  { "ok": "boolean", "deleted": "number", "created": "number" }
  ```
- **에러 케이스**:
  - 404: 할부 정보 없음
  - 409 / 428: PUT 과 같음
  - 500: 서버 내부 오류

### ~~POST /api/installments/:id/reopen~~ — 없앴다(#205)
`#295` 가 만든 되돌리기 경로다. **스윕이 있어서 존재하던 기능이라 스윕과 함께
사라졌다.**

되돌려도 다음 조회에서 스윕이 다시 완료로 바꿨기 때문에, `#295` 는 "기간이
끝났으면 되돌리기를 막는다" 는 판정(`can_reopen`)을 붙여야 했다. 그 판정 조건은
`완료 && !만료` 였는데 `완료` 를 만드는 것이 스윕뿐이고 스윕은 만료일 때만 돌아,
**정상 흐름에서는 성립할 수 없는 조건**이었다.

상태를 계산으로 바꾼 지금은 개월수나 시작월을 고치면 상태가 곧바로 따라온다 —
`PUT /api/installments/:id` 가 되돌리기가 하려던 일을 그대로 한다.

응답 필드 `can_reopen`·`reopen_blocked_reason` 도 함께 없앴다.

### GET /api/installments/:id/derived
이 할부가 만든 거래 목록.

- **응답 스키마**: `{ "data": [ transactions 행 ] }`

### DELETE /api/installments/:id
- **요청 파라미터**:
  - `id` (path parameter, required): 할부 ID
- **응답 스키마**:
  ```json
  {
    "ok": "boolean",
    "derived": { "deleted": "number" }
  }
  ```
- **비고**: 딸린 파생 거래를 같은 트랜잭션에서 지운다. 고아 행이 남지 않는다.
- **에러 케이스**:
  - 500: 서버 내부 오류

## revolving.js

### GET /api/revolving
- **요청 파라미터**:
  - `payment_method_id` (query string, optional): 결제수단 ID
  - `from` (query string, optional): 시작 월
  - `to` (query string, optional): 종료 월
- **응답 스키마**:
  ```json
  {
    "data": [
      {
        "id": "integer",
        "month": "string",
        "payment_method_id": "integer",
        "carried_balance": "number",
        "new_charge": "number",
        "paid_amount": "number",
        "interest": "number",
        "next_carried_balance": "number",
        "payment_method_name": "string"
      }
    ],
    "current_carried_balance": "number"
  }
  ```
- **에러 케이스**:
  - 500: 서버 내부 오류

### POST /api/revolving
- **요청 파라미터**:
  - `month` (body, required): 월
  - `payment_method_id` (body, required): 결제수단 ID
  - `carried_balance` (body, optional, default: 0): 이월잔액
  - `new_charge` (body, optional, default: 0): 신규충전
  - `paid_amount` (body, required): 지불금액
  - `interest` (body, optional, default: 0): 이자
- **응답 스키마**:
  ```json
  {
    "id": "integer",
    "ok": "boolean",
    "derived": { "created": "number", "deleted": "number" }
  }
  ```
- **비고**: `interest` 가 0보다 크면 그 달의 수수료 거래 1건이 함께 만들어진다(#269).
  0이면 만들지 않는다. 한 건짜리 CRUD 라 프리뷰를 요구하지 않는다(ADR 0008 제외 항목).
- **에러 케이스**:
  - 400: 필수 파라미터 누락
  - 409: 해당 월/카드 조합이 이미 등록되어 있음
  - 500: 서버 내부 오류

### PUT /api/revolving/:id
- **요청 파라미터**:
  - `id` (path parameter, required): 리볼빙 ID
  - `month` (body, optional): 월
  - `payment_method_id` (body, optional): 결제수단 ID
  - `carried_balance` (body, optional): 이월잔액
  - `new_charge` (body, optional): 신규충전
  - `paid_amount` (body, optional): 지불금액
  - `interest` (body, optional): 이자
- **응답 스키마**:
  ```json
  {
    "ok": "boolean",
    "derived": { "created": "number", "deleted": "number" }
  }
  ```
- **비고**: 수수료가 바뀌면 파생 거래도 따라 갱신된다. 0으로 고치면 기존 거래가 사라진다.
- **에러 케이스**:
  - 404: 리볼빙 정보 없음
  - 409: 해당 월/카드 조합이 이미 등록되어 있음
  - 500: 서버 내부 오류

### GET /api/revolving/:id/derived
이 리볼빙 이력이 만든 수수료 거래.

- **응답 스키마**: `{ "data": [ transactions 행 ] }`

### DELETE /api/revolving/:id
- **요청 파라미터**:
  - `id` (path parameter, required): 리볼빙 ID
- **응답 스키마**:
  ```json
  {
    "ok": "boolean",
    "derived": { "deleted": "number" }
  }
  ```
- **비고**: 딸린 수수료 거래를 같은 트랜잭션에서 지운다.
- **에러 케이스**:
  - 500: 서버 내부 오류
## debts.js

### GET /api/debts
- **요청 파라미터**: 없음
- **응답 스키마**:
  ```json
  {
    "data": [
      {
        "id": 1,
        "name": "string",
        "balance": number,
        "annual_rate": number,
        "type": "string",
        "memo": "string | null",
        "updated_at": "string",
        "monthly_interest": number
      }
    ],
    "total_balance": number,
    "total_monthly_interest": number
  }
  ```
- **에러 케이스**:
  - 500: DB 오류

### POST /api/debts
- **요청 파라미터**:
  - `loan_type` (body, optional, default `general`): 이자 **계산 방식**. `general` | `credit_line`.
    `type`(용도 분류)과 다른 축이다 — 자세한 것은 `docs/DATA_MODEL.md`
  - `credit_limit` (body, `credit_line` 이면 required): 한도
  - `interest_basis` (body, optional): `daily` | `monthly`. 비우면 유형 기본값
  - `compounds` (body, optional): 이자의 원금 편입 여부. 비우면 유형 기본값
  - `interest_day` (body, optional): 이자 결제일
  - `rate_effective_from` (body, optional): 금리 이력 첫 행의 시작일. 비우면 오늘
  - `annual_rate` 는 **소수를 허용한다** (연 4.17%). 정수만 받던 검증이 실제 금리를
    거부하던 결함을 #285 에서 고쳤다
  ```json
  {
    "name": "string",
    "balance": number,
    "annual_rate": number,
    "type": "string",
    "memo": "string | null"
  }
  ```
- **응답 스키마**:
  ```json
  {
    "id": number,
    "ok": true
  }
  ```
- **에러 케이스**:
  - 400: name 또는 balance 누락
  - 500: DB 오류

### PUT /api/debts/:id
- **요청 파라미터**:
  ```json
  {
    "name": "string",
    "balance": number,
    "annual_rate": number,
    "type": "string",
    "memo": "string | null"
  }
  ```
- **응답 스키마**:
  ```json
  {
    "ok": true
  }
  ```
- **에러 케이스**:
  - 404: debt 없음
  - 500: DB 오류

### DELETE /api/debts/:id
- **요청 파라미터**: 없음
- **응답 스키마**:
  ```json
  {
    "ok": true,
    "derived": { "deleted": "number" }
  }
  ```
- **비고**: 파생 이자 거래 → 이자 이력 → 부채 순으로 같은 트랜잭션에서 지운다.
  이력을 먼저 지우면 어떤 거래가 이 부채 것이었는지 찾을 수 없어 고아 행이 남는다.
- **에러 케이스**: 없음

### POST /api/debts/:id/interest
- **요청 파라미터**:
  ```json
  {
    "rate": number,
    "interest_amount": number,
    "log_date": "string",
    "memo": "string | null"
  }
  ```
- **응답 스키마**:
  ```json
  {
    "ok": true,
    "balance_after": number,
    "derived": { "created": "number" }
  }
  ```
- **비고**: 이자 기록·잔액 갱신·이자 거래 생성이 한 트랜잭션이다(#269).
  `interest_amount` 가 0이면 거래를 만들지 않는다.
- **에러 케이스**:
  - 404: debt 없음
  - 400: rate, interest_amount, log_date 누락
  - 500: DB 오류

### GET /api/debts/:id/derived
이 부채의 이자 기록이 만든 거래 전부.

- **응답 스키마**: `{ "data": [ transactions 행 ] }`

### GET /api/debts/:id/repayments
부분상환 이력. 최근 상환이 위로 온다.

- **응답 스키마**: `{ "data": [ debt_repayments 행 ] }`

### POST /api/debts/:id/repayments
부분상환을 기록하고 잔액을 줄인다(#287).

`debts.balance` 를 직접 고치는 대신 여기를 거치게 하는 것이 요점이다. 직접 고치면
언제 얼마를 갚았는지가 남지 않아 과거 이자를 재계산할 수 없다.

- **요청 파라미터**:
  - `amount` (body, required): 총 상환액. 0보다 큰 정수
  - `repaid_on` (body, required): `YYYY-MM-DD`
  - `principal_portion` / `interest_portion` (body, optional): 배분을 직접 넣을 때.
    **둘을 더한 값이 `amount` 와 같아야 한다.** 비우면 전액이 원금분이 된다
  - `memo` (body, optional)
- **응답 스키마**:
  ```json
  {
    "ok": true, "id": "integer",
    "principal_portion": "number", "interest_portion": "number",
    "balance_before": "number", "balance_after": "number",
    "derived": { "created": "number" }
  }
  ```
- **비고**: 이력·잔액·거래가 한 트랜잭션이다. **원금분만 잔액에서 뺀다** — 이자분은
  이미 잔액에 편입돼 있던 이자를 갚는 것이라 전액을 빼면 이중으로 줄어든다.
  거래는 `origin='debt_repayment'` 로 만들어지고 거래내역에서 수정·삭제할 수 없다.
- **에러 케이스**: 404 (부채 없음), 400 (금액·날짜·배분 합)

### DELETE /api/debts/:id/repayments/:repaymentId
상환 기록을 지우고 **원금분만큼** 잔액을 되돌린다. 딸린 거래도 함께 지운다.

`balance_after` 로 되돌리지 않는다 — 그 사이에 다른 상환이나 이자가 있었으면 그것들까지 되감긴다.

- **응답 스키마**: `{ "ok": true, "restored": "number", "derived": { "deleted": "number" } }`
- **에러 케이스**: 404

### GET /api/debts/:id/interest-projection?from=&to=
마이너스통장의 기간 이자를 계산한다(#286). **읽기 전용 — DB 를 바꾸지 않는다.**

이자를 실제로 기록하는 것은 `POST /api/debts/:id/interest` 이고, 여기서는 "이 기간에
얼마가 붙는가" 만 보여준다. ADR 0008 이 읽기 전용 계산을 프리뷰 대상에서 제외한 것과
같은 성격이다.

구간을 **잔액 변동점과 금리 변경점 양쪽에서** 자른다. 변동금리 계좌에서 현재 금리로
소급 계산하면 그때 청구된 금액과 다르다.

- **요청 파라미터**: `from`, `to` (query, required, `YYYY-MM-DD`. `[from, to)` 반개구간)
- **응답 스키마**:
  ```json
  {
    "data": {
      "postings": [
        {
          "date": "string", "from": "string", "to": "string",
          "interest": "number",
          "balance_before": "number", "balance_after": "number",
          "over_limit": "boolean",
          "segments": [{ "from": "string", "to": "string", "days": "number",
                         "balance": "number", "annual_rate": "number", "interest": "number" }]
        }
      ],
      "total_interest": "number",
      "accrued_since_last_posting": "number",
      "capitalized": "number",
      "final_balance": "number"
    }
  }
  ```
- **비고**: `interest_day` 가 있으면 매월 그날이 회차 경계가 되고, 없으면 기간 전체가
  한 회차다. 복리(`compounds`)면 회차마다 이자가 잔액에 편입되어 다음 회차 이자가
  늘어난다. 한도를 넘어도 계산은 계속되고 `over_limit` 로만 알린다.
- **에러 케이스**:
  - 400: 기간 형식·순서 오류 / 그 구간의 금리 이력 없음 / 기간 계산을 지원하지 않는 유형
  - 404: 부채 없음

### GET /api/debts/:id/rates
금리 이력. 최근 적용분이 위로 온다.

- **응답 스키마**: `{ "data": [ debt_rate_history 행 ] }`

### POST /api/debts/:id/rates
금리를 바꾼다. 열려 있던 구간을 **전날로 닫고** 새 구간을 연다(#285).

변동금리(3개월 주기 등)를 통보받을 때마다 여기로 넣는다. `PUT /api/debts/:id` 는
금리를 건드리지 않는다 — 금리는 시점이 붙어야 의미가 있고, 덮어쓰면 과거 이자를
그때 금리로 재현할 수 없다.

- **요청 파라미터**:
  - `annual_rate` (body, required): 연이율. **소수 허용** (연 4.17% 등)
  - `effective_from` (body, required): `YYYY-MM-DD`. 이 금리가 적용되기 시작한 날
  - `memo` (body, optional): 예 `3개월 재산정`
- **응답 스키마**: `{ "ok": true, "id": "integer", "closed": "number" }` — `closed` 는 닫은 이전 구간 수
- **비고**: 같은 `effective_from` 으로 다시 넣으면 그 행을 고친다. 날짜 오타를
  바로잡을 때마다 이력이 늘면 읽을 수 없다. 미래 날짜로 넣으면 `debts.annual_rate`
  (현재 금리)는 바뀌지 않는다.
- **에러 케이스**: 404 (부채 없음), 400 (금리 범위·날짜 형식)

### GET /api/debts/:id/rate-on?date=YYYY-MM-DD
그 시점에 적용되던 연이율. 이력보다 앞선 날짜면 `null` 이다.

**`null` 을 0 으로 흘리지 않는다.** 금리를 모르는 구간을 0% 로 계산하면 이자가 조용히 사라진다.

- **응답 스키마**: `{ "data": "number | null" }`
- **에러 케이스**: 400 (날짜 형식)

### GET /api/debts/:id/interest-log
- **요청 파라미터**: 없음
- **응답 스키마**:
  ```json
  {
    "data": [
      {
        "id": 1,
        "debt_id": number,
        "log_date": "string",
        "rate_at_time": number,
        "interest_amount": number,
        "balance_before": number,
        "balance_after": number,
        "memo": "string | null"
      }
    ]
  }
  ```
- **에러 케이스**:
  - 500: DB 오류
## cardPolicies.js

카드사 할부 정책 마스터(#266). 저장은 개월수 하나당 한 행이고, 화면은 구간으로
입력·표시한다(#271).

**부분무이자는 뒤쪽이 면제된다.** 카드사 안내가 "6개월 부분무이자(4회차부터 면제)"
형태이고, 앞 회차일수록 할부잔액이 커서 수수료도 크기 때문에 비싼 구간을 고객이
부담한다. `free_from_sequence` 가 그 "면제 시작 회차" 다.

`effective_from` / `effective_to` 로 시점별 정책을 남긴다. 덮어쓰기로 관리하면
과거 할부의 이자 계산이 소급해서 바뀐다.

### GET /api/card-policies
- **요청 파라미터**:
  - `payment_method_id` (query, optional): 결제수단으로 거르기
  - `months` (query, optional): 개월수로 거르기
  - `on` (query, optional): 이 날짜에 유효한 것만
- **응답 스키마**: `{ "data": [ card_installment_policies 행 + payment_method_name ] }`

### GET /api/card-policies/effective
특정 시점에 유효한 정책 1건. 이자 계산이 쓰는 조회다.

- **요청 파라미터**: `payment_method_id`, `months`, `on` (모두 required)
- **응답 스키마**: `{ "data": 정책 행 | null }`
- **에러 케이스**: 400 — 셋 중 하나라도 빠짐

### POST /api/card-policies/range
개월수 구간을 개월수별 행으로 펼쳐 **한 트랜잭션에** 등록한다.

- **요청 파라미터**:
  - `payment_method_id` (body, required)
  - `from_month` / `to_month` (body, required): 개월수 구간. 2 이상 60 이하
  - `policy_type` (body, required): `무이자` / `부분무이자` / `유이자`
  - `annual_rate` (body, optional, default 0)
  - `free_from_sequence` (body, 부분무이자면 required): 수수료가 **면제되기 시작하는 회차**.
    카드사 안내의 "4회차부터 면제" 를 그대로 넣는다. 그 앞 회차는 고객 부담이다.
    2 이상이어야 하고 구간의 시작 개월수를 넘을 수 없다
  - `effective_from` (body, required) / `effective_to` (body, optional)
  - `memo` (body, optional)
- **응답 스키마**: `{ "ok": true, "created": "number" }`
- **비고**: 펼치기를 서버가 하는 이유는 원자성이다. 화면이 개월수마다 POST 하면
  중간에 겹침으로 막혔을 때 앞부분만 저장된 상태가 남는다. 겹침은 **전부 먼저
  확인하고** 하나라도 걸리면 아무것도 넣지 않는다.
- **에러 케이스**:
  - 400: 필수값 누락 / 구간이 뒤집힘 / 정책 종류와 값이 어긋남
  - 409: 겹치는 개월수가 있음. 어느 개월인지 문구에 담는다

### POST /api/card-policies
개월수 1건 등록. 구간 입력 화면은 `/range` 를 쓴다.

- **요청 파라미터**: `payment_method_id`, `months`, `policy_type`, `effective_from` (required),
  `annual_rate`, `free_from_sequence`, `effective_to`, `memo` (optional)
- **응답 스키마**: `{ "id": "integer", "ok": true }`
- **에러 케이스**: 400 (검증 실패), 409 (기간 겹침)

### PUT /api/card-policies/:id
- **요청 파라미터**: POST 와 같음 (부분 갱신)
- **응답 스키마**: `{ "ok": true }`
- **에러 케이스**: 404, 400, 409

### DELETE /api/card-policies/range
목록에 구간으로 보이는 것을 구간째 지운다.

- **요청 파라미터**: `payment_method_id`, `from_month`, `to_month`, `effective_from` (모두 query, required)
- **응답 스키마**: `{ "ok": true, "deleted": "number" }`
- **비고**: `effective_from` 까지 일치해야 지운다. 같은 개월수라도 적용 기간이
  다르면 별개 정책이라 함께 사라지면 안 된다.
- **에러 케이스**: 400 — 구간을 특정할 수 없음

### DELETE /api/card-policies/:id
- **응답 스키마**: `{ "ok": true }`
- **에러 케이스**: 404

## savings.js

### GET /api/savings
- **요청 파라미터**: 없음
- **응답 스키마**:
  ```json
  {
    "data": [
      {
        "id": "integer",
        "name": "string",
        "monthly_contribution": "number",
        "start_date": "string (date)",
        "maturity_date": "string (date) | null",
        "expected_payout": "number | null",
        "category_id": "integer | null",
        "status": "string",
        "category_name": "string | null"
      }
    ]
  }
  ```
- **에러 케이스**:
  - 500: DB 오류 시

### POST /api/savings
- **요청 파라미터**:
  ```json
  {
    "name": "string",
    "monthly_contribution": "number",
    "start_date": "string (date)",
    "maturity_date": "string (date) | null",
    "expected_payout": "number | null",
    "category_id": "integer | null"
  }
  ```
- **응답 스키마**:
  ```json
  {
    "id": "integer",
    "ok": "boolean"
  }
  ```
- **에러 케이스**:
  - 400: name, monthly_contribution, start_date 중 하나 이상 누락
  - 500: DB 오류 시

### PUT /api/savings/:id
- **요청 파라미터**:
  ```json
  {
    "name": "string",
    "monthly_contribution": "number",
    "start_date": "string (date)",
    "maturity_date": "string (date) | null",
    "expected_payout": "number | null",
    "category_id": "integer | null",
    "status": "string"
  }
  ```
- **응답 스키마**:
  ```json
  {
    "ok": "boolean"
  }
  ```
- **에러 케이스**:
  - 404: 해당 ID의 적금 상품 없음
  - 500: DB 오류 시

### DELETE /api/savings/:id
- **요청 파라미터**: 없음
- **응답 스키마**:
  ```json
  {
    "ok": "boolean"
  }
  ```
- **에러 케이스**: 없음

### POST /api/savings/:id/mature
- **요청 파라미터**:
  ```json
  {
    "settle_date": "string (date) | null"
  }
  ```
- **응답 스키마**:
  ```json
  {
    "ok": "boolean",
    "principal": "number",
    "interest": "number",
    "payout": "number"
  }
  ```
- **에러 케이스**:
  - 404: 해당 ID의 적금 상품 없음
  - 400: 이미 만기 처리된 상품 또는 데이터 누락
  - 500: DB 오류 시

## transactions.js

### GET /

- **요청 파라미터**
  - `limit` (선택, 기본값: 100): 반환할 항목 수
  - `offset` (선택, 기본값: 0): 오프셋
  - `from` (선택): 시작 날짜 (YYYY-MM-DD 형식)
  - `to` (선택): 종료 날짜 (YYYY-MM-DD 형식)
  - `category_id` (선택): 카테고리 ID

- **응답 스키마**
  ```json
  {
    "data": [
      {
        "id": integer,
        "date": string,
        "category_id": integer,
        "amount": number,
        "payment_method_id": integer,
        "payment_style": string,
        "merchant": string,
        "memo": string,
        "category_name": string,
        "major_type": string,
        "payment_method_name": string
      }
    ],
    "total": integer
  }
  ```

- **에러 케이스**
  - 500: 서버 내부 에러

### GET /period-comparison

- **요청 파라미터**
  - `period` (선택, 기본값: monthly): 비교 기간 유형 (daily|weekly|monthly|yearly)
  - `date` (선택): 비교 기준 날짜 (YYYY-MM-DD 형식)

- **응답 스키마**
  ```json
  {
    "period": string,
    "anchorDate": string,
    "currentLabel": string,
    "previousLabel": string,
    "data": [
      {
        "label": string,
        "currentDate": string,
        "previousDate": string,
        "currentIncome": number,
        "currentExpense": number,
        "previousIncome": number,
        "previousExpense": number
      }
    ],
    "summary": {
      "currentIncome": number,
      "previousIncome": number,
      "incomeDiff": number,
      "incomeDiffPercent": number,
      "currentExpense": number,
      "previousExpense": number,
      "expenseDiff": number,
      "expenseDiffPercent": number,
      "currentNet": number,
      "previousNet": number,
      "netDiff": number,
      "netDiffPercent": number
    }
  }
  ```

- **에러 케이스**
  - 400: 유효하지 않은 날짜 또는 기간 형식
  - 500: 서버 내부 에러

### GET /:id

- **요청 파라미터**
  - `id` (필수): 트랜잭션 ID

- **응답 스키마**
  ```json
  {
    "id": integer,
    "date": string,
    "category_id": integer,
    "amount": number,
    "payment_method_id": integer,
    "payment_style": string,
    "merchant": string,
    "memo": string,
    "category_name": string,
    "major_type": string,
    "payment_method_name": string
  }
  ```

- **에러 케이스**
  - 404: 트랜잭션을 찾을 수 없음
  - 500: 서버 내부 에러

### POST /

- **요청 파라미터**
  - `date` (필수): 거래 날짜 (YYYY-MM-DD 형식)
  - `category_id` (필수): 카테고리 ID
  - `amount` (필수): 금액
  - `payment_method_id` (선택): 결제 수단 ID (카드사 단위)
  - `card_product_id` (선택): 카드 상품 ID. 어느 카드로 결제했는지(#302)
  - `payment_style` (선택, 기본값: 일시불): 결제 방식
  - `merchant` (선택): 가맹점
  - `memo` (선택): 메모

- **응답 스키마**
  ```json
  {
    "id": integer
  }
  ```

- **에러 케이스**
  - 400: 필수 필드 누락 / `card_product_id` 가 없는 카드 /
    `card_product_id` 와 `payment_method_id` 가 맞는 짝이 아님
  - 500: 서버 내부 에러

- **비고**: `card_product_id` 를 보내면 그 카드가 달린 카드사와 맞는지 확인한다.
  화면은 둘을 한 선택지로 고르지만 API 는 따로 받으므로, 여기서 막지 않으면
  "삼성카드로 결제한 하나 A카드" 가 저장되고 카드 전략 계산이 그걸 그대로 믿는다.

  보내지 않으면 NULL 이다 — **"미상"** 은 전용 값이 아니라 NULL 이다(#306).

### PUT /:id

- **요청 파라미터**
  - `id` (필수): 트랜잭션 ID
  - `date`: 거래 날짜 (YYYY-MM-DD 형식)
  - `category_id`: 카테고리 ID
  - `amount`: 금액
  - `payment_method_id`: 결제 수단 ID (카드사 단위)
  - `card_product_id`: 카드 상품 ID. **보내지 않으면 지워진다** —
    `payment_method_id` 와 같은 규칙이다. COALESCE 를 쓰면 null 을 보내도 옛 값이
    남아 "카드사는 알지만 어느 카드인지 모른다"(#306 의 미상)로 되돌릴 길이 없어진다
  - `payment_style`: 결제 방식
  - `merchant`: 가맹점
  - `memo`: 메모

- **응답 스키마**
  ```json
  {
    "ok": boolean
  }
  ```

- **에러 케이스**
  - 500: 서버 내부 에러


### DELETE /:id
- **Method**: DELETE
- **Path**: `/api/transactions/:id`
- **요청 파라미터**: 
  - `id` (path parameter): 삭제할 거래의 ID
- **응답 스키마**: 
  ```json
  { "ok": true }
  ```
- **에러 케이스**:
  - 500: DB 오류

### DELETE /
- **Method**: DELETE
- **Path**: `/api/transactions`
- **설명**: 일괄 삭제. 선택 항목 삭제(`ids`) 또는 전체 초기화(`all: true`) 중 하나를 요청 본문으로 전달
- **요청 본문** (다음 중 하나):
  ```json
  { "ids": [1, 2, 3] }
  ```
  ```json
  { "all": true }
  ```
- **응답 스키마**:
  ```json
  { "ok": true, "deleted": integer }
  ```
- **에러 케이스**:
  - 400: `ids`(비어있지 않은 배열) 또는 `all: true` 중 하나가 필요함 / `ids`에 유효한 정수가 없음
  - 500: DB 오류

### GET /summary/dashboard
- **Method**: GET
- **Path**: `/api/transactions/summary/dashboard`
- **요청 파라미터**: 없음
- **응답 스키마**:
  ```json
  {
    "thisMonth": "YYYY-MM",
    "income": number,
    "expense": number,
    "available": number,
    "installmentsDue": number,
    "revolvingPaid": number,
    "budgets": [
      {
        "name": string,
        "major_type": string,
        "monthly_budget": number,
        "spent": number
      }
    ],
    "categoryBreakdown": [
      {
        "category": string,
        "total": number,
        "budget": number
      }
    ],
    "dailyTrend": [
      {
        "date": "YYYY-MM-DD",
        "income": number,
        "expense": number
      }
    ],
    "weeklyTrend": [
      {
        "week": "YYYY-MM-DD",
        "income": number,
        "expense": number
      }
    ],
    "monthlyTrend": [
      {
        "month": "YYYY-MM",
        "income": number,
        "expense": number
      }
    ],
    "topMerchants": [
      {
        "merchant": string,
        "total": number,
        "count": number
      }
    ]
  }
  ```
- **에러 케이스**:
  - 500: DB 오류

### GET /summary/category-breakdown
- **Method**: GET
- **Path**: `/api/transactions/summary/category-breakdown`
- **요청 파라미터**:
  - `from`: 시작 날짜 (YYYY-MM-DD)
  - `to`: 종료 날짜 (YYYY-MM-DD)
- **응답 스키마**:
  ```json
  {
    "data": [
      {
        "category": string,
        "total": number
      }
    ]
  }
  ```
- **에러 케이스**:
  - 400: `from`, `to` 파라미터 없음
  - 500: DB 오류

### GET /summary/budget-status
- **Method**: GET
- **Path**: `/api/transactions/summary/budget-status`
- **요청 파라미터**:
  - `month`: 조회할 달 (YYYY-MM, 선택. 없으면 이번 달)
- **응답 스키마**: 대시보드 `budgets` 와 같은 계산이다(예산이 있는 활성 카테고리, 그 달 그 카테고리 거래 합)
  ```json
  {
    "month": "YYYY-MM",
    "data": [
      {
        "name": string,
        "major_type": string,
        "monthly_budget": number,
        "spent": number
      }
    ]
  }
  ```
- **에러 케이스**:
  - 400: `month` 형식 오류
  - 500: DB 오류

### GET /summary/budget-projection
- **Method**: GET
- **Path**: `/api/transactions/summary/budget-projection`
- **요청 파라미터**:
  - `month`: 조회할 달 (YYYY-MM, 선택. 없으면 이번 달)
- **응답 스키마**: 예산이 있는 활성 카테고리마다 월말 추정의 재료를 나눠서 준다(#750). 추정·판정은 호출부가 한다
  ```json
  {
    "month": "YYYY-MM",
    "today": "YYYY-MM-DD",
    "state": "past | current | future",
    "daysInMonth": number,
    "elapsedDays": number,
    "data": [
      {
        "id": number,
        "name": string,
        "major_type": string,
        "monthly_budget": number,
        "spent": number,
        "spentToDate": number,
        "recordedAhead": number,
        "recurringAhead": number,
        "trendBase": number
      }
    ]
  }
  ```
  - `spent` 는 `budget-status` 와 같은 값(그 달 전체)이고 `spentToDate + recordedAhead` 와 같다
  - `recordedAhead`: 오늘 뒤 날짜로 이미 기록된 거래. 할부 회차는 늘 «할부회차금» 분류라 다른 분류에서는 대개 0
  - `recurringAhead`: 오늘 뒤 반복거래 발생분 중 아직 거래가 없는 것의 합
  - `trendBase`: 오늘까지 직접 입력·임포트(`origin='manual'`) 거래만. 파생·반복 거래는 빠진다
- **에러 케이스**:
  - 400: `month` 형식 오류
  - 500: DB 오류

### GET /summary/top-merchants
- **Method**: GET
- **Path**: `/api/transactions/summary/top-merchants`
- **요청 파라미터**:
  - `from`: 시작 날짜 (YYYY-MM-DD)
  - `to`: 종료 날짜 (YYYY-MM-DD, 포함)
  - `limit`: 개수 (기본 10, 최대 50)
- **응답 스키마**: 대시보드 `topMerchants` 와 같은 계산이다(할부·리볼빙·부채이자 파생 거래 제외)
  ```json
  {
    "data": [
      {
        "merchant": string,
        "total": number,
        "count": number
      }
    ]
  }
  ```
- **에러 케이스**:
  - 400: `from`, `to` 없음 또는 형식 오류
  - 500: DB 오류

### GET /summary/spending
- **Method**: GET
- **Path**: `/api/transactions/summary/spending`
- **요청 파라미터**:
  - `from`: 시작 날짜 (YYYY-MM-DD)
  - `to`: 종료 날짜 (YYYY-MM-DD, 포함)
  - `category_id`: 카테고리 id (쉼표로 여러 개)
  - `merchant`: 가맹점 이름 일부. 여러 번 주면 하나라도 맞는 결제를 센다
  - `payment_method_id`: 결제수단 id
  - `group_by`: `none`(기본) · `category` · `merchant` · `month`
- **응답 스키마**: 지출만 센다(수입 제외, 할부·리볼빙·부채이자 파생 거래 제외). `groups` 는 최대 100개, `month` 는 달 오름차순, 나머지는 합계 내림차순
  ```json
  {
    "from": string,
    "to": string,
    "group_by": string,
    "total": number,
    "count": number,
    "groups": [
      {
        "key": string,
        "total": number,
        "count": number
      }
    ]
  }
  ```
- **에러 케이스**:
  - 400: `from`, `to` 없음 또는 형식 오류, 모르는 `group_by`
  - 500: DB 오류

### GET /suggest/category
- **Method**: GET
- **Path**: `/api/transactions/suggest/category`
- **요청 파라미터**:
  - `merchant`: 가맹점명 (query parameter)
- **응답 스키마**:
  ```json
  {
    "category_id": number | null,
    "confidence": "완전일치" | "부분일치" | "없음"
  }
  ```
- **에러 케이스**: 없음

### GET /suggest/merchants
- **Method**: GET
- **Path**: `/api/transactions/suggest/merchants`
- **요청 파라미터**:
  - `limit`: 최대 반환 개수 (기본값: 10)
- **응답 스키마**:
  ```json
  {
    "data": [
      string
    ]
  }
  ```
- **에러 케이스**: 없음

## audit.js

모든 쓰기의 전후 값과 1단계 실행취소(#297, #300, #301). 캡처는 라우트가 아니라 DB
트리거가 한다 — 라우트 기록은 새 라우트를 쓰는 사람이 한 줄 빠뜨리면 그 경로만
조용히 안 남는다.

### GET /api/audit/undoable
방금 한 작업 중 되돌릴 수 있는 것 1건. 없으면 `null`.

**되돌릴 수 없는 작업(임포트·복원·시스템)에는 아무것도 주지 않는다.** 화면이
버튼을 낼지 말지를 여기서 판단하므로, 화면이 규칙을 따로 갖지 않는다.

- **응답 스키마**:
  ```json
  { "undoable": { "action_id": "string", "label": "string|null", "ts": "string",
                  "affected": "number", "tables": ["string"], "ops": ["string"] } }
  ```
- **비고**: `label` 은 대개 `null` 이다(#298 에서 선택으로 뒀다). 화면이 "방금 한
  작업" 같은 무의미한 말 대신 이름을 지어낼 수 있도록 `tables` 와 `ops` 를 함께 준다.
  `affected` 는 몇 건이 되돌아가는지다 — 큰 작업은 사용자가 확인하고 눌러야 한다(ADR 0008).

### POST /api/audit/undo
- **요청 파라미터**: `action_id` (body, optional). 없으면 가장 최근 후보를 되돌린다
- **응답 스키마**: `{ "ok": true, "reverted": "number" }`
- **에러 케이스**:
  - 400: 되돌릴 작업이 없음 / 이미 되돌린 작업 / 시스템 작업을 직접 지정 /
    **그 사이 값이 또 바뀜**
- **비고**: 쓰기 전에 현재 행이 `after_json` 과 같은지 본다. 다르면 그 뒤에
  누군가(또는 스윕이) 또 바꾼 것이고, 그대로 되돌리면 그 변경을 **조용히 덮어쓴다.**
  조용히 덮어쓰는 게 최악이라 거부한다. 거부되면 데이터는 하나도 안 바뀐다.

  되돌리기 자체도 로그에 남지만 `actor='system'` 이라 다시 후보에 오르지 않는다 —
  되돌리기의 되돌리기 루프가 생기지 않는다.

### GET /api/audit/log
- **요청 파라미터**:
  - `actor` (query, optional): `user` / `mcp` / `system` / `import` / `all`
  - `limit` / `offset` (query, optional)
- **응답 스키마**: `{ "data": [ audit_log 행 ], "total": "number" }`
- **비고**: 화면 기본값은 `user` 다. 조회마다 도는 시스템 스윕(#205)을 섞으면 목록을
  뒤덮어 사용자가 자기 작업을 찾을 수 없다.

## dataIntegrity.js

데이터가 어긋난 곳을 한 번에 훑는다. **고치지 않고 보여주기만 한다** — 무엇을 고칠지는
사용자가 정한다.

### GET /api/data-integrity
- **응답 스키마**: `{ "checks": [{ "name": "string", "count": "number", "samples": [...] }] }`
- **비고**: 현재 검사 항목 — 비ISO 날짜 형식 / `payment_style` 이상값 / `major_type`
  이상값 / 금액이 비정상적으로 작은 임포트 건 / 종료됐어야 하는데 진행중으로 남은 할부 /
  카테고리 없는 거래 / 중복 승인번호. `samples` 는 최대 20건만 준다.

## cardProducts.js

카드 상품(#274, #306). `payment_methods` 는 **카드사 단위**라 개별 카드를 표현할 수
없다. 부수지 않고 옆에 붙인다.

**`payment_method_id` 에 UNIQUE 를 걸지 않는다.** 같은 카드사 카드 두 장을 표현할
수 없으면 이 구조의 목적이 사라진다.

### GET /api/card-products
- **요청 파라미터**: `payment_method_id` (query, optional)
- **응답 스키마**: `{ "data": [ card_products 행 + payment_method_name ] }`

### GET /api/card-products/unassigned-count
아직 어느 카드인지 정하지 않은 신용 거래 수.

- **응답 스키마**: `{ "unassigned": "number" }`
- **비고**: 기존 거래의 카드 상품은 **추측하지 않는다.** 역추정하면 그럴듯하지만
  틀렸을 때 전략 계산이 조용히 잘못된 답을 낸다. 사용자가 재매핑을 언제 끝냈는지
  알 수 있어야 해서 이 수를 낸다.

### POST /api/card-products/remap/preview
지난 거래를 카드 상품에 붙일 때 **무엇이 몇 건 바뀌는지** 계산한다(#302 3단계).
**DB 를 바꾸지 않는다** — ADR 0008 의 프리뷰 단계다.

- **요청 파라미터**:
  - `card_product_id` (required, 숫자검증): 옮겨 갈 카드
  - `from` / `to` (optional): 기간. `YYYY-MM-DD`
  - `merchant` (optional): 가맹점 부분일치
  - `min_amount` / `max_amount` (optional, 숫자검증): 금액대
  - `include_assigned` (optional, boolean): 이미 다른 카드로 지정된 거래까지 포함
- **응답 스키마**:
  ```
  { "target": {...}, "count": "number", "already_assigned": "number",
    "samples": [{ "id", "date", "merchant", "amount", "before", "after" }],
    "preview_token": "string", "remaining_unassigned": "number", "undoable": true }
  ```
- **에러 케이스**: 400 — 카드 미지정 / 없는 카드 / 기간 형식이 `YYYY-MM-DD` 아님 /
  금액이 숫자 아님
- **비고**: 대상은 **그 카드가 달린 카드사의 거래**로 고정된다. 카드사를 따로 받으면
  "삼성카드 거래를 하나 A카드로" 가 가능해지는데, 그건 재매핑이 아니라 결제수단
  변경이고 거래 입력이 할 일이다.

  **금액은 부호 없이 받는다.** 거래 금액이 전부 양수로 저장되고 지출·수입은
  카테고리 대분류가 가른다 — 음수를 넣으면 아무것도 안 걸린다.

  이미 그 카드인 거래는 `count` 에 세지 않는다. 바뀌지 않는 것을 세면 건수가
  사실이 아니게 된다.

  기간 형식이 틀리면 400 이다. SQLite 의 문자열 비교라 `2026-8-1` 같은 값은 오류
  없이 조용히 0건이 되거나 엉뚱하게 걸린다 — 사용자는 조건을 걸었다고 믿는다.

### POST /api/card-products/remap
확인한 뒤에만 쓴다. 프리뷰가 준 지문을 요구한다.

- **요청 파라미터**: 프리뷰와 같음 + `preview_token` (required)
- **응답 스키마**: `{ "ok": true, "updated": "number", "remaining_unassigned": "number", "target": {...} }`
- **에러 케이스**:
  - 400: 프리뷰와 같음
  - 428: `preview_token` 없음 (`preview_required: true`)
  - 409: 프리뷰 이후 대상이 달라짐 (`preview_stale: true`)
- **비고**: **화면에서만 막고 엔드포인트가 열려 있으면 원칙이 반쪽이 된다**(ADR 0008).
  지문은 대상의 id 뿐 아니라 금액과 현재 카드까지 넣어 만든다 — id 만 넣으면 그
  사이 같은 거래가 다른 카드로 지정된 것을 못 잡는다.

  재매핑 전체가 한 `action_id` 로 묶이고 `카드 재매핑 → <카드 이름>` 라벨이 붙어,
  `/api/audit/undo` 로 통째로 되돌아간다.

### POST /api/card-products
- **요청 파라미터**:
  - `payment_method_id`, `issuer`, `product_name`, `card_type` (required)
  - `annual_fee` (optional, 숫자검증)
  - `prev_month_threshold` (optional, 숫자검증): 전월 실적 기준액. 없으면 조건 없음
  - `billing_cycle_day` / `statement_close_day` (optional, 숫자검증): 결제일 / 마감일. 1~31
  - `memo` (optional)
- **응답 스키마**: `{ "id": "number", "ok": true }`
- **에러 케이스**:
  - 400: 필수값 누락 / 카드 종류가 목록 밖 / 결제일·마감일이 1~31 밖 /
    전월 실적 기준액이 음수 / 없는 결제수단
  - 409: 같은 카드사에 같은 이름의 카드가 이미 있음
- **비고**: 청구 주기 세 필드는 **비워 둘 수 있다.** 사용자가 자기 카드의
  결제일·마감일을 모를 수 있고, 모르는 것을 0 이나 1 로 채우면 계산이 틀린 답을
  자신 있게 낸다.

  **전월 실적은 달력 월이다**(전월 1일 ~ 말일). `statement_close_day` 는 **청구
  이용기간**을 정하는 값이지 실적 산정기간이 아니다 — 이 문서가 한동안 반대로
  적고 있었고, 실거래로 재니 실적 판정이 뒤집혔다(#398). 자세한 근거는
  `docs/DATA_MODEL.md` 의 카드 절에 있다.

### PUT /api/card-products/:id
보내지 않은 필드는 기존 값을 잇는다.

- **에러 케이스**: 404 — 없는 카드. 그 외 POST 와 같음

### DELETE /api/card-products/:id
- **비고**: 삭제해도 거래는 남는다. `card_product_id` 가 NULL 로 돌아가 "미상" 이
  될 뿐이다 — 거래를 지우면 가계부 기록이 사라지므로 그럴 수 없다.

## cardBenefits.js

카드별 할인·적립 조건(#274).

**시장 전체 카드 비교는 범위 밖이다.** 상품 정보를 주는 공식 API 가 없고 크롤링은
약관·정확성 양쪽에서 믿을 수 없다. 사용자가 자기 카드를 직접 넣는다.

### GET /api/card-benefits
- **요청 파라미터**: `card_product_id` (query, optional)
- **응답 스키마**: `{ "data": [ card_benefits 행 + category_name, product_name, issuer ] }`

### POST /api/card-benefits
- **요청 파라미터**:
  - `card_product_id` (required, 숫자검증), `benefit_type` (required): `할인` / `적립`
  - `rate` (required): % . **0 이상 100 이하**
  - `category_id` (optional, 숫자검증): 없으면 전 가맹점
  - `merchant_pattern` (optional): 없으면 그 카테고리 전체
  - `monthly_cap` (optional, 숫자검증): 없으면 무제한
  - `min_amount` (optional, 숫자검증, default 0): 건당 최소 결제액
  - `memo` (optional)
- **응답 스키마**: `{ "id": "number", "ok": true }`
- **에러 케이스**: 400 — 혜택 종류가 목록 밖 / 비율이 0~100 밖 / 한도·최소액이 음수 /
  없는 카드 / 없는 카테고리
- **비고**: `rate` 0 은 유효하다. "이 카테고리에는 혜택 없음" 을 명시적으로 적어 두는
  쓰임이 있다 — 안 적은 것과 없다고 적은 것은 다르다.

### PUT /api/card-benefits/:id
보내지 않은 필드는 기존 값을 잇는다. 일부만 보내는 호출부가 안 보낸 값을 기본값으로
덮으면 사용자가 적어 둔 한도가 조용히 사라진다.

- **에러 케이스**: 404 — 없는 혜택. 그 외 POST 와 같음

### DELETE /api/card-benefits/:id
- **비고**: **실제로 지운다.** 카드·결제수단과 달리 지난 기록으로서의 값이 없고
  거래가 참조하지도 않는다. 소프트 삭제를 두면 목록에서 걸러야 할 상태만 는다.
  카드를 지우면 `ON DELETE CASCADE` 로 혜택도 사라진다.

## recurringRules.js — #278~#280 에서 늘어난 것

004 의 월 단위 규칙에 주기·기간이 붙었다. 기존 행은 `freq='monthly'`, `interval=1` 로
남아 동작이 바뀌지 않는다.

### GET /api/recurring-rules/catchup
기동 시 따라잡기(#279)의 결과. 화면이 "무엇이 새로 생겼는지" 를 알리는 데 쓴다.

- **응답 스키마**:
  ```json
  { "created": "number", "skipped": "number", "rules": "number",
    "today": "string", "details": [{ "rule_id": "number", "merchant": "string", "created": "number" }] }
  ```
- **비고**: catch-up 은 **상한을 두지 않는다.** 공백이 길어도 규칙대로 전부 만든다 —
  사용자가 규칙으로 이미 의사를 밝혔는데 "156건을 만들까요" 를 되묻는 것은 규칙의
  취지를 없앤다. 대신 몇 건이 생겼는지 화면이 반드시 알려야 한다.

### GET /api/recurring-rules/:id/reactivation-preview
꺼둔 규칙을 **다시 켜면 무엇이 생기는지** 미리 센다(#489). **DB 를 바꾸지 않는다.**

- **응답 스키마**:
  ```json
  { "ruleId": "number", "merchant": "string", "amount": "number",
    "from": "string", "to": "string", "today": "string",
    "dates": ["string"], "count": "number", "totalAmount": "number",
    "alreadyActive": "boolean" }
  ```
- **비고**: 판정 규칙이 따라잡기와 **같아야** 한다 — 여기서 보여준 것과 실제로 생기는
  것이 다르면 프리뷰가 거짓이 된다. 그래서 같은 구간 계산과 같은 «이미 처리한 달»
  판정을 쓰고, 이미 만들어진 발생일도 뺀다.
- 규칙이 없으면 404.

### POST /api/recurring-rules/:id/reactivate
규칙을 다시 켠다(#489). **거래를 만들지 않는다** — 다음 따라잡기가 무엇을 볼지만 정한다.

- **요청 본문**: `{ "mode": "all" | "from-now" | "from-date", "startsOn": "YYYY-MM-DD" }`
  - `all` — 꺼져 있던 구간을 그대로 채운다. `last_run_on` 을 건드리지 않는다
  - `from-now` — 그 구간을 버린다. `last_run_on` 을 오늘로 밀어 따라잡기가 안 보게 한다
  - `from-date` — 적용 시작일을 옮겨 그 날부터 재개한다. `starts_on` 과 `last_run_on` 을
    함께 옮기므로 **규칙의 정의가 바뀐다.** 그 앞의 발생일은 영구히 대상에서 빠진다
    (`startsOn` 필수, `YYYY-MM-DD`)
- **응답 스키마**: `{ "ok": true, "data": { "ok": true, "mode": "string", "ruleId": "number", "today": "string" } }`
- **비고**: 모르는 `mode` 나 형식이 어긋난 `startsOn` 은 400. 「프리뷰 → 확인 → 실행」
  에서 실행 쪽이고, 프리뷰는 위 엔드포인트다.

### GET /api/recurring-rules/:id/delete-preview
- **동작**: 규칙을 끄기 전에, 그 규칙이 따라잡기로 만든 거래(`origin='recurring'`, `origin_ref_table='recurring_rules'`)의 건수·합계를 준다(#681). 확인 버튼으로 만든 거래(origin=manual)는 사용자가 확정한 것이라 세지 않는다
- **응답**: `{ rule_id, generated_count, generated_total }` · 404 없는 규칙

### DELETE /api/recurring-rules/:id
- **Query**: `withTransactions=1`(선택)
- **동작**: 규칙을 지우지 않고 끈다(`is_active=0`). `withTransactions=1` 이면 그 규칙이 따라잡기로 만든 거래도 함께 지운다. `recurring_occurrences` 의 발생 기록은 남기고 연결만 끊는다
- **응답**: `{ ok: true, deleted_transactions }` · 404 없는 규칙

### POST /api/recurring-rules/preview
이 규칙을 **만들면** 따라잡기가 몇 건을 만드는지 센다(#744). **DB 를 바꾸지 않는다.**

- **Body**: `POST /api/recurring-rules` 와 같다(같은 정규화·검사 함수)
- **응답**: `{ rule: {category_id, merchant, amount, day_of_month, payment_method_id, payment_style, freq, interval, starts_on, ends_on, month_of_year}, from, to, today, dates: string[], count, totalAmount }`
- **비고**: 새 규칙은 처리한 달·발생 기록이 없으므로 `windowFor`·`occurrencesBetween` 만으로 `runCatchup` 과 같은 수가 나온다(`newRulePreview`). 시작일이 미래면 `count` 0. 오류는 생성과 같은 400

### GET /api/recurring-rules/due
이번 달(기본값) 아직 처리하지 않은 규칙 목록. 대시보드의 "이번 달 반복 거래 확인" 이
쓴다.

- **요청 파라미터**: `month` (query, optional): `YYYY-MM`. 형식이 어긋나면 400
- **응답 스키마**: `{ "month": "string", "data": [ recurring_rules 행 + category_name, payment_method_name ] }`
- **비고**: 따라잡기(#279)가 자동으로 만드는 것과 별개다. 이쪽은 사용자가 확인하고
  `confirm` / `skip` 을 누르는 흐름이다.
- **대상**: 켜진 규칙 중 그 달에 유효한 것만(`starts_on` < 다음 달 1일, `ends_on` 이 없거나 ≥ 그 달 1일). 기간이 끝났거나 아직 시작 안 한 규칙은 켜져 있어도 빠진다(#837). 기준은 «그 달에 걸치는가» 라서, 그 달 중순에 시작하는 규칙은 들어간다. MCP `ft_recurring_rules` 의 `activeCount` 는 «오늘 유효한가» 로 세므로 두 수가 다를 수 있다

### POST / PUT /api/recurring-rules — 늘어난 필드
- `freq` (optional, default `monthly`): `daily` / `monthly` / `yearly`
- `interval` (optional, default 1): 1 이상
- `starts_on` (optional): `YYYY-MM-DD`. **생략하면 새 규칙은 오늘, 수정은 기존 값**(기존 값이 비어 있으면 빈 채로 둔다, #840)
  - 시작일이 빈 규칙의 `interval` 을 2 이상으로 바꾸거나 그 상태로 `freq` 를 바꾸면 `starts_on` 이 필요하다. 없으면 400(`starts_on is required when interval is 2 or more`)
  - **하한(#679)**: 오늘 기준 10년 전보다 과거면 400(`starts_on must not be earlier than <날짜> (10 years ago)`). 수정에서는 기존 값과 다를 때만 검사한다
- `ends_on` (optional): `YYYY-MM-DD` 또는 null(무기한). `starts_on` 보다 빠르면 400
- `month_of_year` (optional): 1~12. `freq='yearly'` 에서만 의미가 있다
- `day_of_month`: `monthly`/`yearly` 면 required. `daily` 면 생략 가능하고 `starts_on` 의 일자로 채운다(시작일이 비어 있으면 기존 일자)

- **비고**: 보내지 않은 반복 필드는 **기존 값을 잇는다.** 일부만 보내는 호출부가
  있어서(재활성화), 안 보낸 값을 기본값으로 덮으면 연 반복의 지정 월과 종료일이
  조용히 사라진다. 명시적 `null` 은 지우려는 뜻이므로 값이 아니라 키의 유무로 가른다.

  `starts_on` 을 API 에서 선택으로 둔 이유는 생략한 기존 호출을 400 으로 만들면 이미
  있는 경로가 깨지기 때문이다. 화면은 필수로 받는다. 시작일 없이 저장된 옛 규칙을 고칠 때만 비워 둘 수 있다.

## banksaladImport.js

뱅크샐러드 「가계부 내역」 엑셀의 **지출**(카드, 매핑한 간편결제 등)을 거래로 넣는다(#816, #818, #820). 판정은
`services/banksaladImport` 가 하고, 미리보기와 실행이 같은 계획(`planImport`)을 쓴다.
쓰기는 한 트랜잭션이고 `actor` 는 `import` 다(#298).

뱅크샐러드 형식에는 승인번호와 할부 정보가 없어 카드 임포트와 판정이 다르다.

- `타입=지출` 행만 읽는다. 수입·이체는 개수만 센다(`otherTypeRows`). 금액 0 행도 개수만 센다(`zeroAmountRows`).
- 아래 판정은 **앱 결제수단 단위**로 한다. 뱅크샐러드 결제수단 여러 개가 한 결제수단으로 모이면
  할부·기존 거래를 함께 쓴다. 건수는 원래 뱅크샐러드 결제수단별로 센다.
- 결제수단 → `payment_methods`: 이름이 `○○카드` 인 결제수단에서 `○○` 를 키워드로 삼아,
  `카드` 가 들어간 뱅크샐러드 결제수단 이름에 **하나만** 들어 있으면 붙인다. `신용카드`·`체크카드`
  (기본 분류값)는 키워드가 되지 않는다. 못 붙인 것은 넣지 않고 `unmapped` 로 알린다.
- 덮어쓰기: DB 옆 `banksalad-mapping.json`(기본 `data/`, gitignore 대상. 경로는 `BANKSALAD_MAPPING_PATH`
  로 바꿀 수 있다). `{ "paymentMethods": { "<뱅크샐러드 결제수단>": "<결제수단 이름>" | null },
  "categories": { "<대분류>/<소분류>" | "<대분류>": { "major_type", "name" } },
  "exclude": [{ "date": "YYYY-MM-DD", "amount": <파일 금액 그대로, 정수·부호 포함>, "method"?: "<뱅크샐러드 결제수단>",
  "merchant"?: "<내용>" }] }`. `null` 은 넣지 않음. 개인 카드 이름이 들어가므로 저장소에 두지 않는다.
- 제외 목록(#820): `exclude` 항목 하나가 맞는 행 하나를 넣지 않는다(`excluded`). 부분 취소된 할부(매달 원래
  회차 청구 + 환급), 할부 전환(총액이 원 결제와 다름)처럼 규칙으로 맞출 수 없는 행을 위한 것이다. 환불
  짝짓기보다 먼저 적용한다. 가져올 대상 행 중 어디에도 안 맞은 항목은 `excludeUnmatched` 로 돌려준다.
  형식이 틀린 항목이 있으면 400 — 조용히 무시하면 빼려던 행이 들어간다.
- 기준일은 두지 않는다(#818). 앱 기록이 띄엄띄엄이라 「마지막 입력일 이후만」 으로 자르면 그 앞의
  빈 기간이 채워지지 않는다. 범위를 줄이려면 `since` 를 쓴다(`before_since`).
- 환불(지출인데 양수 금액)은 같은 파일의 앞선 같은 금액 결제(같은 결제수단 우선, 없으면 다른
  결제수단)와 짝지어 둘 다 넣지 않는다(`refund_pair`). 짝이 없으면 앱에 있는 같은 결제수단·금액의
  결제(90일 안)를 찾아 있으면 음수로 넣고, 없으면 넣지 않고 `unpairedRefunds` 로 돌려준다
  (`refund_unpaired`). 캐시백·부분 취소를 지출 감소로 넣지 않기 위해서다.
- 할부: 등록된 할부와 (결제수단, 구매일, 총액)이 맞거나, (결제수단, 월 청구액)이 맞고 날짜가 구매월~
  마지막 청구월 안이면(할부 하나당 달마다 한 번) `installment`. 카드가 아닌 결제수단의 행은 자기 결제수단
  할부에 더해 **카드 결제수단에 등록된 할부**도 같은 규칙으로 본다(#820). 간편결제로 산 카드 할부는 회차가
  간편결제 쪽 행으로 찍히기 때문이다. 할부 한 건의 달별 회차는 결제수단과 상관없이 한 번만 쓴다.
  카드 결제수단의 행은 다른 카드의 할부와 맞추지 않는다.
- 기존 거래: 같은 결제수단·금액이고 날짜가 ±1일(반복 규칙 거래는 ±3일) 안이면 그 거래 하나를 쓰고
  건너뛴다(`duplicate` / `recurring`). 기존 거래 하나는 한 행에만 쓰인다.
- 카드가 아닌 결제수단(유형이 `신용`·`체크` 가 아닌 것, 예: 간편결제를 `현금성 결제` 로 매핑)의 행은
  같은 날·같은 금액의 카드 결제가 파일이나 앱에 있으면 넣지 않는다(`paid_by_card`). 간편결제와 연결
  카드에 같은 돈이 두 줄로 나오기 때문이다.
- 분류: 덮어쓰기 → 소분류·대분류와 이름이 같은 카테고리가 하나뿐이면 그것 → 없으면 `미분류`.
  뱅크샐러드 분류는 메모(`뱅크샐러드: 대분류>소분류`)에 남긴다. 결제방식은 `일시불`.

### POST /api/banksalad-import
- **요청**: `multipart/form-data`, 필드 `file` (`.xlsx`/`.xls`, 10MB)
- **요청 파라미터**: `preview` (query) — `true` 면 DB 를 바꾸지 않는다. `since` (query, `YYYY-MM-DD`) — 이전 행은 넣지 않는다
- **응답 스키마**:
  ```
  {
    "preview": "boolean", "since": "YYYY-MM-DD | null",
    "imported": "number (실행일 때만)",
    "expenseRows": "number", "otherTypeRows": "number", "zeroAmountRows": "number",
    "invalid": [{ "line": "number", "reason": "날짜 | 금액 | 결제수단" }],
    "methods": [{ "method": "string", "paymentMethod": "string", "paymentMethodId": "number",
                  "paymentMethodType": "string", "mapping": "keyword | override",
                  "rows": "number", "new": "number", "newAmount": "number", "refunds": "number",
                  "skipped": { "before_since", "excluded", "refund_pair", "refund_unpaired", "installment",
                               "recurring", "duplicate", "paid_by_card" } }],
    "unmapped": [{ "method": "string", "rows": "number",
                   "reason": "not_card | no_match | ambiguous | excluded | override_not_found" }],
    "unpairedRefunds": [{ "method", "date", "amount": "음수", "merchant" }],
    "excludeUnmatched": [{ "index": "number (0부터)", "date", "amount", "method?", "merchant?" }],
    "totals": { "new": "number", "newAmount": "number", "categorized": "number",
                "byMonth": { "YYYY-MM": { "count": "number", "amount": "number" } } }
  }
  ```
- **비고**: 시트 `가계부 내역` 이 없거나 열 제목(날짜·타입·금액·결제수단)을 못 찾으면 400.
  매핑 파일이 JSON 이 아니거나 `exclude` 형식이 틀리면 400, `since` 형식이 틀려도 400. `invalid` 에는 가맹점명을 넣지 않는다.

## cardImport.js

카드사 이용내역 엑셀을 거래로 넣는다(#34, #102). 파싱은 `services/cardImport` 가 하고
카드사 판별도 그쪽이다 — 이 라우트는 업로드·미리보기 분기·집계만 한다.

지원 카드사는 농협·롯데·삼성·하나·현대·신한이다. 신한은 전용 파서 없이 공통 임포트
엔진 프로파일 `config/import-profiles/shinhan.export.v1.json` 으로 읽는다(#813).

**한 파일이 실패해도 나머지는 계속 처리한다.** 실패를 예외로 올리면 30개 중 하나가
깨졌을 때 전부 헛수고가 된다. 파일별 결과에 `ok: false` 로 담고 사유를 함께 준다.

`actor` 를 `import` 로 구분한다(#298). 파일에서 들어온 대량 삽입은 사용자가 한 건씩
넣은 것과 실행취소 단위가 다르다.

### POST /api/card-import
- **요청**: `multipart/form-data`, 필드 `files` (최대 30개, 파일당 10MB)
- **요청 파라미터**: `preview` (query) — `true` 면 저장하지 않고 건수만 센다
- **응답 스키마**:
  ```
  {
    "results": [
      { "filename": "string", "ok": true,
        "cardCompanyLabel": "string", "count": "number", "skipped": "number" },
      { "filename": "string", "ok": false, "error": "string" }
    ],
    "totals": { "files": "number", "succeeded": "number", "failed": "number",
                "count": "number", "skipped": "number", "imported": "number" }
  }
  ```
- **비고**: `count`/`skipped` 는 미리보기, `imported`/`skipped` 는 실제 저장에서 채워진다.
  `totals` 는 성공한 파일만 합산한다. 파일이 없으면 400, 용량 초과도 400.

### POST /api/card-import/single
`file` 필드 하나를 받는 하위호환 경로. 새 화면은 위 경로를 쓴다.

- **요청**: `multipart/form-data`, 필드 `file`
- **응답 스키마**: 위 `results` 한 건과 같은 모양(`filename` 없이 파싱 결과 그대로)
- **비고**: 여기서는 실패를 400 으로 올린다. 파일이 하나뿐이라 부분 성공이 없다.

## csvImport.js

신한카드 CSV 본문을 텍스트로 받는다. 신한 엑셀은 이제 `/api/card-import` 로 들어온다(#813) — CSV 는 승인번호·할부 구분이 없어 모두 일시불로 저장되므로, 엑셀이 없을 때의 대안으로 남긴다. 그래서 엑셀
경로(`/api/card-import`)와 달리 `multipart` 가 아니라 JSON 본문이다.

### POST /api/csv-import
- **요청 파라미터**: `preview` (query) — `true` 면 저장하지 않는다
- **요청 본문**: `{ "cardCompany": "string", "csvText": "string" }`
- **응답 스키마**
  - 미리보기: `{ "cardCompany", "cardCompanyLabel", "count", "skipped", "invalid", "invalidRows" }`
  - 저장: `{ "imported", "skipped", "invalid", "invalidRows", "errors": ["string"] }`
  - `invalidRows`: `[{ "line": 3, "raw": "2026.13.45,가맹점,20000", "reason": "날짜를 읽을 수 없습니다" }]` — `line` 은 헤더를 1행으로 센 CSV 행 번호, `reason` 은 `날짜를` / `금액을` / `날짜와 금액을` 읽을 수 없습니다 중 하나(#689)
- **비고**: `invalid` 는 파싱 단계에서 걸러진 행이다 — 저장 대상에서 아예 빠진다. `invalidRows.raw` 에는 가맹점명이 들어 있으므로 서버 로그에 남기지 않는다.
  `errors` 는 저장 중 실패한 행의 요약이며, **예외 원문을 담지 않는다**(#231).
  둘 중 하나라도 빠지면 400.

## data.js

거래내역 전용 백업·복원. 설정 백업(`/api/export/settings`)과는 다른 경로다 —
그쪽은 카테고리·결제수단·설정값만 다룬다.

### GET /api/data/export
- **응답 스키마**: `{ "exported_at": "ISO8601", "schema_version": 4, "transactions": [...] }`
- **비고**: `Content-Disposition: attachment` 로 내려준다. 파일명은
  `finance-backup-YYYYMMDD.json`. `schema_version` 은 `origin` 3필드가 늘면서 4 가
  됐다(#268) — 이걸 안 내보내면 복원 시 파생 거래가 전부 `manual` 이 되어 잠금이 풀린다.
  `exported_at` 은 의도적으로 UTC 다(메타데이터이지 로컬 날짜가 아니다).

### POST /api/data/import
- **요청 본문**: `{ "mode": "append" | "overwrite", "transactions": [...], "confirm": "string" }`
- **응답 스키마**: `{ "ok": true, "imported", "skipped", "deleted", "total" }`
  (+ 조건부 `legacy_fields_defaulted`, `fk_fallback`)
- **비고**: `overwrite` 는 **기존 거래를 전부 지운다.** 화면의 확인 대화상자와 별개로
  `confirm: "DELETE_ALL"` 을 요구한다 — API 를 직접 부르는 경로까지 막기 위한 토큰이라
  화면 쪽 확인만 믿지 않는다. 없으면 400.

  백업의 FK 값이 현재 DB 에 없을 수 있다(다른 기기 복원, 결제수단 초기화 등).
  `foreign_keys=ON` 이라 그대로 넣으면 트랜잭션 전체가 롤백되므로, **있는 값만 넣고
  나머지는 NULL 로 떨어뜨린 뒤** `fk_fallback: true` 로 알린다. 구버전 백업이라
  기본값으로 채운 칸이 있으면 `legacy_fields_defaulted: true`.

  `actor` 는 `import` 다 — 복원은 DB 를 통째로 갈아끼우므로 실행취소 대상에서 뺀다(#300).

## cardStrategy.js

"지금 이 결제를 어느 카드로 할 것인가"(#277, M8). 카드 등록(`card_products`)과
혜택(`card_benefits`)이 모두 있어야 의미 있는 답이 나온다.

전월실적 판정 기간은 **달력월**이다. 청구 이용기간(결제일·마감일 기준)과 다르며,
섞으면 판정이 뒤집힌다 — `docs/DATA_MODEL.md` 의 카드 절 참조.

### GET /api/card-strategy/thresholds
카드별 전월실적 달성 현황.

- **요청 파라미터**: `asOf` (query, `YYYY-MM-DD`, 기본값 오늘)
- **응답 스키마**: `{ "data": [{ "cardProductId", "issuer", "productName", "isActive", ...threshold }], "asOf" }`
- **비고**: **비활성 카드도 함께 내린다**(#410). 감추면 "지난달 이 카드로 30만원 썼는데
  목록에 없다" 가 되어 소프트 삭제로 과거를 보존한 목적이 반쯤 사라진다. 화면이 흐리게
  표시하고 추천에서만 빼도록 `isActive` 로 표시만 붙인다.

### GET /api/card-strategy/threshold-transactions
전월 실적에 잡힌 거래를 **카드별로 나눠** 돌려준다(#526).

- **요청 파라미터**: `asOf` (optional, `YYYY-MM-DD`) — 없으면 오늘
- **응답 스키마**:
  ```
  { "data": [{ "cardProductId", "issuer", "productName", "countedTotal",
               "transactions": [{ "id", "date", "merchant", "amount", "excluded" }] }],
    "period": { "start", "end" }, "asOf": "string" }
  ```
- **비고**: 자동 제외(수입·파생 행)는 **목록에 넣지 않는다.** 사용자가 토글할 수
  있는 것은 실적에 실제로 잡히는 거래뿐이고, 못 바꾸는 것을 보여주면 눌러 보고
  나서 아무 일도 안 일어난다. `countedTotal` 은 제외를 반영한 합계다.

### GET /api/card-strategy/tiers/:cardProductId
카드에 등록된 실적 구간을 돌려준다(#526). `min_spend` 오름차순.

- **응답 스키마**: `{ "data": [{ "id", "min_spend", "rate", "label" }] }`
- **비고**: 구간이 없으면 빈 배열이다. 그 카드는 `card_products.prev_month_threshold`
  단일 임계값으로 예전처럼 판정된다.

### PUT /api/card-strategy/tiers/:cardProductId
그 카드의 구간을 **통째로 교체**한다(#526).

- **요청 파라미터**: `tiers` (required) — `[{ min_spend, rate?, label? }]`
- **응답 스키마**: `{ "ok": true, "data": [...] }`
- **에러 케이스**: 400 — 구간 목록 없음 / `min_spend` 가 숫자가 아니거나 음수 /
  같은 `min_spend` 가 둘 / `rate` 가 음수. 404 — 없는 카드
- **비고**: 행 단위 수정이 아니라 통째 교체다. "구간 3개를 2개로" 가 삭제+수정
  조합이 되면 중간 상태에서 하한이 겹칠 수 있고, 겹치면 어느 요율을 쓸지
  정할 수 없다. 트랜잭션으로 감싸 중간 상태가 남지 않게 한다.

### POST /api/card-strategy/exclusions
거래 하나를 카드 실적 집계에서 뺀다(#526).

- **요청 파라미터**: `transaction_id` (required), `reason` (optional)
- **응답 스키마**: `{ "ok": true }`
- **에러 케이스**: 400 — id 가 숫자가 아님. 404 — 없는 거래
- **비고**: 카드사 실적 규칙은 카드마다 달라 자동 판정만으로 못 맞춘다. 같은
  거래를 두 번 넣어도 안전하다(`INSERT OR IGNORE`).

### DELETE /api/card-strategy/exclusions/:transactionId
다시 실적에 넣는다.

- **응답 스키마**: `{ "ok": true, "restored": "number" }`
- **비고**: 행을 지우는 것이라 "되돌렸다" 가 별도 상태로 남지 않는다 — 그 이력은
  감사 로그가 들고 있다. 없는 것을 지워도 200 이고 `restored` 가 0 이다.

### GET /api/card-strategy/estimate · `payment_style`
지금 결제하면 어느 카드가 나은가. 거래 입력 화면이 부른다.

- **요청 파라미터**: `amount` (required, 숫자), `category_id` (optional), `merchant` (optional), `asOf` (optional)
- **응답 스키마**: `{ "data": [카드별 추정, 혜택 내림차순], "comparable": "boolean", "capUnknown": true, "asOf" }`
- **비고**: `data` 에서 **비활성 카드는 빠진다.** 지금 결제할 카드를 고르는 화면이라
  못 쓰는 카드를 1위로 올리면 그대로 틀린 답이 된다(#410).

  `comparable` 은 카드가 2장 이상일 때만 `true` 다. 카드가 하나뿐인데 "이게 최선입니다"
  라고 말하면 안 된다 — 비교 대상이 없는 것과 비교해서 이긴 것은 다르다.
  `capUnknown` 은 월 한도 소진분을 계산에 넣지 못했다는 표시다.

  `amount` 가 없거나 숫자가 아니면 400.

### GET /api/card-strategy/comparison
지난 결제를 다른 카드로 했다면 얼마나 달랐을까.

- **요청 파라미터**: `from` / `to` (query, `YYYY-MM-DD`) — 기본 구간은 **최근 3개월**
- **응답 스키마**: `{ ...비교결과, "period": { "from", "to" }, "thresholdEstimated": "boolean" }`
- **비고**: 기간을 안 주면 전 기간을 훑게 되는데 몇 년 전 결제를 지금 카드로 다시
  계산하는 것은 의미가 없어 기본값을 둔다. `from > to` 면 400.

  수입은 카드 혜택 대상이 아니라 제외한다. `thresholdEstimated` 가 `true` 면 실적
  판정이 추정이라는 뜻이고, **차액도 추정이다** — 화면이 이어서 말해야 한다.

## cardOverseas.js

이미 들어와 있는 결제에 **해외 표시를 채운다**(#710 · ADR 0010).

마이그레이션 034 가 `transactions.is_overseas` 를 만들면서 **백필하지 않았다** —
추론으로 얻은 값을 사람 확인 없이 실거래에 박으면 되돌리기가 사람 몫이 된다.
임포터는 새로 들어오는 결제에 표시를 달지만, 그 전에 들어온 것은 여기서 채운다.

「해외결제인가」 는 **카드사가 분류한 것**이다. 명세서에 원 통화(`,USD:22.00`)나
말미 국가코드(` USA`)가 찍혔다는 것이 그 분류의 신호다. **이름으로 짐작하지
않는다** — 실측(실DB 580건)에서 이름만 해외 서비스인 결제가 49건 있었고 그중
표시가 붙은 것은 18건이었다.

### GET /api/card-overseas/backfill/preview
무엇이 몇 건 바뀌는지 계산한다. **DB 를 바꾸지 않는다** — ADR 0008 의 프리뷰 단계다.

받을 조건이 없어서 `GET` 이다(`cardProducts` 의 재매핑 프리뷰는 기간·가맹점·금액을
본문으로 받아 `POST` 다). 「표시가 있는데 안 선 것」 이 대상 전부다.

- **요청 파라미터**: 없음
- **응답 스키마**:
  ```json
  {
    "count": "number",
    "amount": "number",
    "byEvidence": { "currency": "number", "country": "number" },
    "samples": [{ "id": "number", "date": "string", "merchant": "string",
                  "amount": "number", "evidence": "'currency' | 'country'" }],
    "preview_token": "string",
    "undoable": true
  }
  ```
- **비고**: `byEvidence` 와 `samples` 가 **근거**다. 건수만 내면 사용자가 확인할
  수 없고, 그건 확인이 아니라 통보다. 이미 표시가 선 거래는 세지 않으므로 두 번
  돌리면 두 번째는 0건이다.

### POST /api/card-overseas/backfill
확인한 뒤에만 쓴다. 프리뷰가 낸 지문을 요구한다.

- **요청 파라미터**: `preview_token` (required)
- **응답 스키마**: `{ "ok": true, "updated": "number", "remaining": "number" }`
- **비고**:
  - 지문이 없으면 **428** `{ "preview_required": true }`. 화면에서만 막고
    엔드포인트가 열려 있으면 원칙이 반쪽이 된다(ADR 0008).
  - 프리뷰 이후 대상이 달라졌으면 **409** `{ "preview_stale": true }`.
  - **되돌리는 방향은 하지 않는다.** 표시가 없는데 `is_overseas` 가 선 거래는
    사람이 손으로 세운 것일 수 있고, 기계가 내리면 사람 판단을 지운다.
  - 감사 라벨 `해외결제 표시 채우기 N건` 으로 묶여 되돌리기가 된다(#298).

## stocks.js

한국투자증권(KIS) 주가 조회. **기본적으로 꺼져 있다**(#150) — 계좌 개설 전이라
`KIS_ENABLED=false` 이고, 서비스가 예외 대신 `enabled: false` 를 값으로 돌려준다.

### GET /api/stocks/:ticker
- **요청 파라미터**: `ticker` (path)
- **응답 스키마**: `services/kisService.getStockPrice()` 결과 그대로
- **비고**: 비활성 상태면 **503** 과 `{ "error": "주가 조회 기능은 아직 준비 중입니다." }`.
  이 분기가 값으로 처리되므로 500 으로 떨어지는 것은 전부 예상 못한 오류다(FND-18).

## guide.js

앱 안에서 보는 사용 설명서. `docs/GUIDE.md` 를 그대로 내려준다.

### GET /api/guide
- **응답**: `text/markdown` (JSON 이 아니다)
- **비고**: 문서가 없으면 **404** 와 `{ "error": "가이드 문서를 찾을 수 없습니다." }`.
  경로는 `GUIDE_PATH` 환경변수로 바꿔 끼울 수 있다 — 404 경로를 테스트하려면 문서를
  치워야 하는데, 테스트가 중간에 죽으면 저장소 파일이 사라진 채 남기 때문이다.

## advisor.js

재무상담/지출전략 어드바이저(스펙 B). 계산은 `services/advisor/*` 순수 모듈, 라우트는 DB 읽기·검증만 한다.
쓰기는 `cash_anchors` 한 표뿐이고 거래 원장은 건드리지 않는다.

### GET /api/advisor/projection
- **Query**: `asOf`(YYYY-MM-DD, 기본 오늘) · `horizon`(1~120개월, 기본 24) · `simAmount`(원, 선택) · `simMonths`(1~120, 기본 1) · `simStart`(YYYY-MM, 기본 앵커월) · `simLabel`(시나리오 이름, 기본 "추가 지출")
- **동작**: 기준일 이전 최근 보유현금 앵커에서 출발해 월별로 전개. 반복 수입/지출(시점 인식, 일일 규칙은 그 달 일수로 환산)·할부 회차·추가 지출 시나리오(할부, 이름 자유)를 선택적으로 반영
- **응답**: `{ anchor:{month,amount}, horizon, simulated[], base:{timeline[{month,inflow,outflow,net,balance}],minBalance,firstNegativeMonth}, withSim|null, netWorth:{timeline[{month,cash,savings,debt,netWorth}]} }`
- **순자산(#770)**: `netWorth` 는 `base`(추가 지출 시나리오 없는 전망) 기준이다. `cash` = 그 달 `base.balance`, `savings` = `status='진행중'` 적금의 시작월~만기월 원금 누적(이자 미반영), `debt` = 현재 `debts.balance` 합(전망 기간 내내 상수, 원금 상환 미반영), `netWorth = cash + savings − debt`. 현금흐름(`base`·`withSim`)에는 영향이 없다
- **오류**: 400 형식 오류 · 409 앵커 없음

### GET /api/advisor/headroom
- **Query**: `asOf` · `unpaid`(아직 결제 전인 카드사 이름, 쉼표 구분) · `spendDate`·`target`(선택, 기본은 자동)
- **동작**: 앵커는 "결제 후" 잔액으로 본다. `unpaid` 카드만 앵커일까지의 사용분을 `cardBilling` 규칙(결제일·마감일)으로 청구일별 예정 유출로 잡고, 할부 회차는 결제일이 구간 안이면 잡는다. 회차 금액은 장부의 파생 회차(`transactions.origin='installment'`, 정책 이자·끝수 포함)가 정본이고, 파생 회차가 없는 할부만 `monthly_amount + fee_per_month` 로 계산한다(#772·#774)(선결제 카드의 현재 청구서 이전 건은 제외). 결제수단이 카드(결제일·마감일 설정)인 **반복규칙은 현금 고정비가 아니라 그 카드 결제일 유출**로 잡는다(앵커 이후 이용분만, 예: 통신요금 자동납부). 결제일 미설정 신용/체크 카드면 경고 후 현금으로 계산. `spendDate` 기본값은 선결제 카드에 지금 사용하면 청구되는 가장 이른 날, `target` 기본값은 그 뒤 첫 월급 전날
- **응답**: `capacity`(신용카드로 추가 사용 가능액 — spendDate 이후 최저잔액, 그 전에 바닥이면 음수 부족분) · `capacityImmediate`(체크카드·현금으로 즉시 쓸 수 있는 액 — 전 구간 최저잔액) · `scheduled[]` · `timeline[]` · `warnings[]`(결제일 미설정 카드 등)
- **오류**: 400 형식 오류 · 409 앵커 없음/결제일 설정 카드 없음

### GET /api/advisor/anchor
- **Query**: `asOf`(기본 오늘)
- **응답**: 기준일 이전 최근 앵커 `{id,as_of_date,amount,memo}` 또는 `null`

### POST /api/advisor/anchor
- **Body**: `{ as_of_date: 'YYYY-MM-DD', amount: 정수(원), memo? }`
- **동작**: 보유현금 스냅샷을 추가한다(현재시점 리셋). 과거 거래는 지우지 않는다 — 투영의 출발점만 옮긴다
- **응답**: 201 `{id, as_of_date, amount}` · 400 형식 오류

## draftImport.js

영수증·명세서·문자에서 읽어 낸 거래 초안 입력(#748). 미리보기 → 확인 → 저장(ADR 0008). 파싱은 클라이언트 쪽 LLM 이
하고 이 라우트는 구조화된 초안만 받는다. 초안 스키마에 카드번호·승인번호·계좌번호 필드는 없다.

### POST /api/draft-import/preview
- **Body**: `{ source: 'receipt'|'statement'|'sms'|'other', rows: [{ date, amount, merchant, paymentMethodId?, paymentMethodHint?, categoryId?, installmentMonths?, memo? }] }` (200행까지)
- **동작**: **DB 를 바꾸지 않는다.** 행마다 검사하고(틀린 행은 `valid:false` + `errors`, 전체를 거부하지 않음), 가맹점·메모에 숫자(또는 `*`)가 12자 이상 이어지고 숫자가 4개 이상이면 그 행을 거부한다. 중복 후보 `duplicateOf` = 같은 금액·날짜 ±1일·같아 보이는 가맹점(`installmentDuplicates.merchantMatches`)의 기존 거래 id. 초안 안 중복은 `duplicateInDraft`. `installmentMonths >= 2` 면 `kind:'installment'`. 분류는 지정 > `merchant_category_map` > 같은 이름 가맹점의 최근 수동 거래 분류 > 없음(저장 시 미분류)
- **응답**: `{ source, rows:[{idx, valid, errors[], warnings[], kind, normalized:{date,amount,merchant,memo,installmentMonths,paymentMethodId,paymentMethod,categoryId,category,categoryBasis}, duplicateOf[], duplicateInDraft}], preview_token, undoable:true }`
- **오류**: 400 source·rows 오류

### POST /api/draft-import/commit
- **Body**: 미리보기와 같은 `source`·`rows` + `include`(저장할 행 번호) + `preview_token`
- **동작**: 다시 계산한 지문이 같을 때만 쓴다. `include` 에 무효 행·할부 행·없는 번호가 있으면 전부 거부한다(400). 한 트랜잭션·한 요청이라 `action_id` 하나. MCP 브리지 요청이면 actor=mcp 라 실행취소 대상이다(오너 결정 2026-12-11). 결제방식은 일시불
- **응답**: 201 `{ ok:true, imported, transactionIds[], skipped:[{idx, reason:'invalid'|'installment'|'not_included'}], action_id }`
- **오류**: 428 `{preview_required:true}` · 409 `{preview_stale:true}` · 400

## merchantCategories.js

미분류 거래를 가맹점 단위로 분류하기(#746). 프리뷰 → 확인 → 실행(ADR 0008). 분류를 고르는 것은
호출하는 쪽(MCP 로 붙은 AI 또는 사람)이고, 이 라우트는 무엇이 바뀌는지 보여 주고 확인된 그대로만 쓴다.
미분류 = 대분류가 `미분류` 인 카테고리. 파생 거래(`origin != 'manual'`)는 대상이 아니다.

### GET /api/merchant-categories/uncategorized
- **Query**: `from`·`to`(YYYY-MM-DD, 포함) · `limit`(1~200, 기본 50)
- **응답**: `{ merchantCount, transactionCount, total, truncated, withoutMerchant:{count,total}, merchants:[{merchant,count,total,firstDate,lastDate,sampleDates[],mapping:{categoryId,category,source,kakaoCategoryGroup}|null}] }`. 금액 합이 큰 순서. 메모는 싣지 않는다
- **오류**: 400 날짜 형식

### POST /api/merchant-categories/preview
- **Body**: `{ assignments: [{ merchant, categoryId, applyTo?: 'uncategorized'|'all_past', remember?: boolean }] }` (200개까지, 가맹점 중복 불가)
- **동작**: **DB 를 바꾸지 않는다.** `uncategorized` 는 그 가맹점의 미분류 거래만, `all_past` 는 다른 분류로 된 과거 거래까지 대상이다. `merchant_category_map` 에 `source='manual'` 매핑이 있는 가맹점은 `conflicts` 로 빼고 손대지 않는다
- **응답**: `{ count, amount, affected:[{merchant,categoryId,category,applyTo,count,total,from:[{categoryId,category,count,total}],remember,rememberAction:'insert'|'update'|'none',previousMapping}], conflicts:[{merchant,reason:'manual_mapping',message,mappedCategoryId,mappedCategory,proposedCategoryId}], preview_token, undoable:true }`
- **오류**: 400 지시 오류(빈 목록, 없는·삭제된·미분류 카테고리, 중복 가맹점, applyTo 값)

### POST /api/merchant-categories/apply
- **Body**: 프리뷰와 같은 `assignments` + `preview_token`
- **동작**: 프리뷰를 다시 계산해 지문이 같을 때만 쓴다. 한 트랜잭션·한 요청이라 감사 로그의 `action_id` 하나로 묶이고 실행취소 한 번에 전부 돌아간다. `remember` 는 `merchant_category_map` 에 `source='llm_confirmed'` 로 적는다(manual 은 덮지 않는다)
- **응답**: `{ ok:true, updated, remembered, skipped:[{merchant,reason}], action_id|null }` (바꾼 것이 없으면 `action_id` 는 null)
- **오류**: 428 `{preview_required:true}` 토큰 없음 · 409 `{preview_stale:true}` 프리뷰 뒤 대상·매핑이 바뀜 · 400 지시 오류

## anomalies.js

평소와 다른 결제(#749). 탐지는 `services/anomalyDetect.js` 순수 함수, 라우트는 읽기와 «정상» 판정 기록만 한다.
거래를 지우거나 고치지 않는다. 사기 탐지가 아니라 이 기기에 기록된 거래 기준의 «평소와 다름» 이다.

### GET /api/anomalies
- **Query**: `from`·`to`(YYYY-MM-DD, 선택, 결과로 낼 결제의 날짜 범위) · `kinds`(쉼표 구분, `amount_spike`·`new_merchant_large`·`price_change`·`same_day_duplicate`, 기본 전부) · `include_dismissed`(값이 있으면 «정상» 처리한 것도 낸다)
- **동작**: 수입이 아닌 카테고리의 거래 중 `origin='manual'`(또는 비어 있음)·금액 > 0·가맹점 있는 것만 본다. 비교 이력은 `from` 앞까지 쓴다
  - `amount_spike`: 같은 가맹점 이전 결제 중앙값의 3배 이상, 이전 결제 4회 이상일 때만. 6배 이상이면 `severity: high`
  - `new_merchant_large`: 처음 기록된 가맹점에서 200,000원 이상
  - `price_change`: 같은 금액이 3회 이어진 뒤 금액이 바뀜. 같은 결제가 `amount_spike` 로 잡히면 내지 않는다
  - `same_day_duplicate`: 같은 날·같은 금액·같은 가맹점 2건 이상을 한 묶음으로
- **응답**: `{ data: [{kind, key, transactionIds[], merchant, date, explanation, evidence, severity, dismissed}], dismissedCount }`. `key` 는 `tx:<id>` 또는 `tx:<id>,<id>`
- **오류**: 400 날짜 형식·모르는 kind

### POST /api/anomalies/dismiss
- **Body**: `{ kind, key, reason? }` (`key` 는 목록 값 그대로, 500자 이하. `reason` 은 200자에서 자른다)
- **동작**: `anomaly_dismissals` 에 한 행. 같은 `(kind, key)` 는 한 번만 남는다
- **응답**: `{ ok: true, created: 0|1 }` · 400 kind/key 오류

### POST /api/anomalies/restore
- **Body**: `{ kind, key }`
- **동작**: 판정을 지운다. 다음 목록에 다시 나온다
- **응답**: `{ ok: true, restored: 0|1 }` · 400 kind/key 오류
