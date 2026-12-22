'use strict';
const express = require('express');
const router = express.Router();
const db = require('../db/init');
const { asInt, missingFields, numericBody, requireIdParam } = require('../utils/validate');
const { inactiveRefError } = require('../services/activeRefs');
// :id 형식은 한 곳에서 본다(#734).
router.param('id', requireIdParam);
const { isRealDate } = require('../utils/period');
const { pad2, localYearMonth, monthBounds } = require('../utils/date');
const { serverError, errMsg } = require('../utils/errors');
const { PAYMENT_STYLES, RECURRING_FREQS } = require('../constants');
const {
  getLastCatchupSummary, setLastCatchupSummary, runCatchup, localToday,
  reactivationPreview, reactivateRule, newRulePreview,
} = require('../services/recurringCatchup');
const { detectRecurringCandidates } = require('../services/recurrenceDetect');

// day_of_month가 해당 월의 실제 일수를 넘으면(예: 31일 규칙 + 2월) 그 달의 마지막 날로 맞춘다.
function resolveDate(yearMonth, dayOfMonth) {
  const [y, m] = yearMonth.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const day = Math.min(dayOfMonth, lastDay);
  return `${yearMonth}-${pad2(day)}`;
}

// 달도 글자꼴만 보면 2026-13 이 통과한다. 하루를 붙여 실제 날짜인지 본다.
function isRealMonth(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}$/.test(s) && isRealDate(`${s}-01`);
}

// 글자꼴만 보면 2026-13-45 가 통과한다. utils/period 의 isRealDate 는 달 범위와
// 그 달의 마지막 날까지 본다(#670).
function isYMD(s) { return typeof s === 'string' && isRealDate(s); }

// #278 이 컬럼을 넣었지만 쓰기 경로가 없었다 — 화면에서 만든 규칙은 전부
// monthly/1 에 starts_on 이 비어 있었다. 여기서 받아야 #280 의 편집 화면이 성립한다.
//
// **`starts_on` 은 API 에서 선택이다.** 화면은 필수로 받지만, 생략한 기존 호출을
// 400 으로 만들면 이미 있는 경로가 깨진다.
//
// 생략했을 때 무엇으로 채우는지가 만들 때와 고칠 때 다르다. 수정에서 오늘로
// 채우면 **시작일을 안 보낸 클라이언트가 규칙의 시작일을 조용히 날린다.**
// 기존 행이 있으면 그 값을 잇고, 새 규칙일 때만 오늘로 본다. 기존 값이 비어 있으면
// 빈 채로 둔다(#840). 오늘로 채우면 `/due` 와 MCP 합계가 그 앞 기간을 «시작 전» 으로 센다.
// 보내지 않은 반복 필드는 기존 값을 잇는다. 이 라우트는 일부 필드만 보내는
// 호출부가 있고(재활성화), 안 보낸 값을 기본값으로 덮으면 **연 반복의 지정 월이나
// 종료일이 조용히 사라진다.** 명시적으로 null 을 보낸 것은 지우려는 뜻이므로
// 값이 아니라 키의 유무로 가른다.
function normalizeRuleBody(body, existing = null) {
  const carry = (key, fallback) => (key in body ? body[key] : (existing ? existing[key] : fallback));

  const freq = body.freq || existing?.freq || 'monthly';
  const rawStart = carry('starts_on', null);
  const startsOn = rawStart == null ? (existing ? existing.starts_on : localToday()) : rawStart;

  // daily 는 day_of_month 를 안 쓴다(발생일은 starts_on + interval 로 정해진다).
  // 그래도 컬럼이 NOT NULL 이라 값은 있어야 하므로 시작일의 일자를 넣는다.
  let dayOfMonth = carry('day_of_month', null);
  // 시작일이 빈 규칙은 기존 일자를 잇는다.
  if (dayOfMonth == null && freq === 'daily') {
    dayOfMonth = isYMD(startsOn) ? Number(startsOn.slice(8, 10)) : existing?.day_of_month;
  }

  return {
    ...body,
    freq,
    starts_on: startsOn,
    day_of_month: dayOfMonth,
    interval: carry('interval', 1),
    ends_on: carry('ends_on', null),
    month_of_year: carry('month_of_year', null),
  };
}

function validateRuleBody(body) {
  const missing = missingFields(body, ['category_id', 'merchant', 'amount', 'day_of_month']);
  if (missing.length) return `${missing.join(', ')} required`;
  if (asInt(body.category_id) === null) return 'category_id must be an integer';
  if (asInt(body.amount) === null) return 'amount must be an integer';
  const day = asInt(body.day_of_month);
  if (day === null || day < 1 || day > 31) return 'day_of_month must be an integer between 1 and 31';
  if (body.payment_method_id !== undefined && body.payment_method_id !== null &&
      asInt(body.payment_method_id) === null) return 'payment_method_id must be an integer';
  if (body.payment_style !== undefined && body.payment_style !== null &&
      !PAYMENT_STYLES.includes(body.payment_style)) {
    return `payment_style must be one of ${PAYMENT_STYLES.join(', ')}`;
  }

  if (!RECURRING_FREQS.includes(body.freq)) {
    return `freq must be one of ${RECURRING_FREQS.join(', ')}`;
  }
  if (body.interval !== undefined && body.interval !== null) {
    const n = asInt(body.interval);
    if (n === null || n < 1) return 'interval must be an integer of at least 1';
  }
  // null 은 시작일 없이 저장된 옛 규칙을 고칠 때만 온다(#840). 새 규칙은 오늘로 채워진다.
  if (body.starts_on !== null && !isYMD(body.starts_on)) return 'starts_on must be YYYY-MM-DD';
  if (body.ends_on !== undefined && body.ends_on !== null && body.ends_on !== '') {
    if (!isYMD(body.ends_on)) return 'ends_on must be YYYY-MM-DD';
    // 'YYYY-MM-DD' 는 사전순 비교가 곧 시간순이다.
    if (body.starts_on !== null && body.ends_on < body.starts_on) return 'ends_on must not be earlier than starts_on';
  }
  if (body.month_of_year !== undefined && body.month_of_year !== null && body.month_of_year !== '') {
    const m = asInt(body.month_of_year);
    if (m === null || m < 1 || m > 12) return 'month_of_year must be an integer between 1 and 12';
  }
  return null;
}

// 시작일 하한(#679). 오늘에서 10년 전보다 과거는 오타로 본다 — 「2016」 을 「1916」 으로
// 치면 따라잡기가 거래 1,202건을 만든다. **새로 정해지는 시작일만** 본다: 수정 화면은
// 기존 시작일도 본문에 실어 보내므로, 기존 값과 같으면 오래된 규칙도 그대로 고칠 수 있어야 한다.
const STARTS_ON_YEARS_BACK = 10;
function earliestStartsOn(today = localToday()) {
  const y = Number(today.slice(0, 4)) - STARTS_ON_YEARS_BACK;
  const md = today.slice(5) === '02-29' ? '02-28' : today.slice(5);
  return `${y}-${md}`;
}
function startsOnFloorError(reqBody, body, existing = null) {
  if (!('starts_on' in (reqBody || {}))) return null;
  if (existing && body.starts_on === existing.starts_on) return null;
  const floor = earliestStartsOn();
  return body.starts_on < floor ? `starts_on must not be earlier than ${floor} (${STARTS_ON_YEARS_BACK} years ago)` : null;
}

// 간격이 2 이상이면 시작일이 주기의 기준점이다. 시작일이 빈 규칙의 간격이나 주기를 그렇게
// 바꾸면 매 따라잡기가 조회 시작일을 기준점으로 삼아 매달·매일 만든다. 그래서 시작일을 받는다(#840).
// 이미 그렇게 저장된 규칙의 다른 필드를 고치는 것은 막지 않는다.
function intervalAnchorError(body, existing) {
  if (body.starts_on !== null || !(asInt(body.interval) > 1)) return null;
  if (asInt(body.interval) === existing.interval && body.freq === existing.freq) return null;
  return 'starts_on is required when interval is 2 or more';
}

// 규칙 행에 쓸 값으로 정리한다. INSERT 와 UPDATE 가 같은 정리를 쓰게 한다 —
// 한쪽만 고치면 만들 때와 고칠 때 동작이 갈린다.
function ruleColumns(body) {
  const blank = (v) => (v === undefined || v === null || v === '' ? null : v);
  return {
    category_id: asInt(body.category_id),
    merchant: body.merchant,
    amount: asInt(body.amount),
    day_of_month: asInt(body.day_of_month),
    payment_method_id: body.payment_method_id != null ? asInt(body.payment_method_id) : null,
    payment_style: body.payment_style || '일시불',
    memo: blank(body.memo),
    freq: body.freq,
    interval: body.interval != null && body.interval !== '' ? asInt(body.interval) : 1,
    starts_on: body.starts_on,
    ends_on: blank(body.ends_on),
    // 연 반복이 아니면 월 지정은 의미가 없다. 남겨 두면 주기를 바꿨을 때
    // 안 보이는 값이 계산에 끼어든다.
    month_of_year: body.freq === 'yearly' ? asInt(blank(body.month_of_year)) : null,
  };
}

// GET /api/recurring-rules?include_inactive=1
// 기동 시 따라잡기 결과(#279). 고정 경로이므로 /:id 형태 라우트보다 앞에 둔다 —
// 뒤에 두면 나중에 GET /:id 가 생겼을 때 조용히 가려진다.
router.get('/catchup', (_req, res) => {
  res.json(getLastCatchupSummary());
});

// GET /api/recurring-rules/:id/reactivation-preview — 다시 켜면 무엇이 생기나(#489).
//
// **DB 를 바꾸지 않는다.** 꺼둔 규칙을 다시 켜면 다음 기동의 따라잡기가 꺼져 있던
// 구간을 규칙대로 채우는데, 사용자는 그 사이 거래가 생기는 것을 고른 적이 없다.
// 되돌린 순간에는 아무 일도 없어서 다음 기동 때까지 눈치채지도 못한다.
//
// 고정 세그먼트(`reactivation-preview`)가 뒤에 붙어 '/:id' 와 겹치지 않는다.
router.get('/:id/reactivation-preview', (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: '규칙을 찾을 수 없습니다.' });

    const preview = reactivationPreview(db, id);
    if (!preview) return res.status(404).json({ error: '규칙을 찾을 수 없습니다. 목록을 새로고침한 뒤 다시 시도해 주세요.' });

    res.json(preview);
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

// POST /api/recurring-rules/:id/reactivate  { mode, startsOn? } — 다시 켠다(#489).
//
// **거래를 만들지 않는다.** 다음 따라잡기가 무엇을 볼지만 정한다.
//
//   all       공백을 그대로 채운다
//   from-now  공백을 버리고 오늘부터
//   from-date 적용 시작일을 옮겨 그 날부터 (규칙 정의가 바뀐다)
router.post('/:id/reactivate', (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: '규칙을 찾을 수 없습니다.' });

    const body = req.body || {};
    const result = reactivateRule(db, id, { mode: body.mode, startsOn: body.startsOn });
    if (!result.ok) return res.status(400).json({ error: result.error });

    res.json({ ok: true, data: result });
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

// GET /api/recurring-rules/suggestions — 반복으로 보이는 거래를 제안한다(#499).
//
// **읽기 전용이다.** 자동으로 규칙을 만들지 않는다. 감지는 틀릴 수 있고, 이
// 저장소는 "자동으로 만들어진 것" 이 사용자를 놀라게 하는 문제를 이미 다뤘다
// (#280). 후보를 보여주고 판단을 받는다.
//
// 고정 경로라 '/:id' 형태보다 앞에 둔다.
router.get('/suggestions', (req, res) => {
  try {
    const months = asInt(req.query.months) ?? 12;
    if (months < 1 || months > 60) {
      return res.status(400).json({ error: '조회 기간은 1~60개월 사이로 정해 주세요.' });
    }
    const since = new Date();
    since.setMonth(since.getMonth() - months);
    const from = since.toISOString().slice(0, 10);

    const rows = db.prepare(`
      SELECT date, amount, merchant, category_id, payment_method_id, payment_style, origin
      FROM transactions WHERE date >= ?
    `).all(from);

    // 이미 규칙이 있는 가맹점은 비활성 규칙까지 본다 — 껐다고 해서 다시 권하면
    // 사용자가 끈 이유를 무시하는 셈이다.
    const existing = db.prepare('SELECT merchant FROM recurring_rules').all().map((r) => r.merchant);
    const dismissed = db.prepare('SELECT merchant FROM recurrence_suggestion_dismissals').all().map((r) => r.merchant);

    res.json({
      data: detectRecurringCandidates(rows, { existingMerchants: existing, dismissedMerchants: dismissed }),
      scanned_from: from,
    });
  } catch (e) {
    serverError(res, e, 'recurring-rules');
  }
});

// POST /api/recurring-rules/suggestions/dismiss — 이 가맹점은 반복이 아니다.
//
// 세션이 아니라 DB 에 남긴다. "이번에 안 보겠다" 가 아니라 "이건 반복이 아니다"
// 라는 지속적인 판단이라, 브라우저를 바꿔도 유지돼야 한다.
router.post('/suggestions/dismiss', (req, res) => {
  try {
    const merchant = String((req.body || {}).merchant ?? '').trim();
    if (!merchant) return res.status(400).json({ error: '가맹점을 알 수 없습니다. 목록을 새로고침한 뒤 다시 시도해 주세요.' });

    db.prepare('INSERT OR IGNORE INTO recurrence_suggestion_dismissals (merchant) VALUES (?)').run(merchant);
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, 'recurring-rules');
  }
});

// POST /api/recurring-rules/suggestions/restore — 거절을 되돌린다.
//
// 되돌릴 길이 없으면 실수로 누른 제안이 영영 안 보인다.
router.post('/suggestions/restore', (req, res) => {
  try {
    const merchant = String((req.body || {}).merchant ?? '').trim();
    if (!merchant) return res.status(400).json({ error: '가맹점을 알 수 없습니다.' });

    const r = db.prepare('DELETE FROM recurrence_suggestion_dismissals WHERE merchant = ?').run(merchant);
    res.json({ ok: true, restored: r.changes });
  } catch (e) {
    serverError(res, e, 'recurring-rules');
  }
});

// POST /api/recurring-rules/catchup/run — 따라잡기를 지금 한 번 돌린다(#498).
//
// 지금까지 `runCatchup` 은 기동 경로에서만 불렸다. 이 앱은 사용자가 열 때만
// 프로세스가 살아서(상시 스케줄러가 없다) **규칙을 새로 만들어도 다음 기동까지
// 아무 일도 안 일어난다.** 며칠이 지날 수도 있다.
//
// 함수는 이미 `options` 를 받게 돼 있었다 — 부르는 입구만 없었다.
//
// 프리뷰를 요구하지 않는다. 되돌릴 수 있고(생성된 거래를 지우면 된다) 같은 회차를
// 두 번 만들지 않는다(`INSERT OR IGNORE`). 다만 **몇 건이 생겼는지 응답이 말한다** —
// 공백이 길면 수십 건이 한 번에 생긴다(#280 과 같은 이유).
//
// '/catchup' 뒤, '/:id' 형태보다 앞에 둔다.
router.post('/catchup/run', (req, res) => {
  try {
    const asked = (req.body || {}).today;
    if (asked !== undefined && !isRealDate(String(asked))) {
      return res.status(400).json({ error: '날짜 형식이 올바르지 않습니다. 2026-08-06 처럼 입력해 주세요.' });
    }
    // **미래로는 못 간다.** 넘겨받은 날짜를 그대로 쓰면 아직 오지 않은 회차까지
    // 만들어지고, 그건 사용자가 지우기 전까지 가계부에 남는다.
    const real = localToday();
    const today = asked && String(asked) < real ? String(asked) : real;

    const summary = runCatchup(db, { today });
    setLastCatchupSummary(summary);
    res.json(summary);
  } catch (e) {
    serverError(res, e, 'recurring-rules');
  }
});

// POST /api/recurring-rules/preview — 이 규칙을 만들면 따라잡기가 몇 건을 만드나(#744).
//
// **DB 를 바꾸지 않는다.** 시작일이 과거면 다음 따라잡기가 그 사이를 전부 채운다.
// 만들기 전에 그 수를 보여 주기 위한 것이다. 검사는 만들 때와 같은 함수를 쓴다.
// '/:id' 형태보다 앞에 둔다.
router.post('/preview', (req, res) => {
  try {
    const body = normalizeRuleBody(req.body || {});
    const err = validateRuleBody(body);
    if (err) return res.status(400).json({ error: err });
    const c = ruleColumns(body);
    res.json({ rule: { ...c, memo: undefined }, ...newRulePreview(c) });
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

router.get('/', (req, res) => {
  try {
    const includeInactive = req.query.include_inactive;
    let query = `
      SELECT r.*, c.name AS category_name, c.major_type, p.name AS payment_method_name
      FROM recurring_rules r
      LEFT JOIN categories c ON r.category_id = c.id
      LEFT JOIN payment_methods p ON r.payment_method_id = p.id
    `;
    if (!includeInactive) query += ' WHERE r.is_active = 1';
    query += ' ORDER BY r.day_of_month, r.merchant';
    res.json(db.prepare(query).all());
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

// GET /api/recurring-rules/due?month=YYYY-MM — 이번 달(기본값) 확인 대상 목록
//
// 그 달에 유효한 규칙만 낸다(#837). 규칙을 «10월까지 / 12월부터» 처럼 기간으로 나눠 두면
// 끝난 규칙과 새 규칙이 둘 다 켜져 있는데, 둘 다 내면 같은 고정비가 두 번 보인다.
router.get('/due', (req, res) => {
  try {
    const yearMonth = req.query.month || localYearMonth();
    if (!isRealMonth(yearMonth)) return res.status(400).json({ error: '월 형식이 올바르지 않습니다. 2026-07 처럼 입력해 주세요.' });
    const [start, endExclusive] = monthBounds(yearMonth);
    const rows = db.prepare(`
      SELECT r.*, c.name AS category_name, p.name AS payment_method_name
      FROM recurring_rules r
      LEFT JOIN categories c ON r.category_id = c.id
      LEFT JOIN payment_methods p ON r.payment_method_id = p.id
      WHERE r.is_active = 1
        AND (r.starts_on IS NULL OR r.starts_on < @endExclusive)
        AND (r.ends_on IS NULL OR r.ends_on >= @start)
        AND NOT EXISTS (
          SELECT 1 FROM recurring_rule_months m WHERE m.rule_id = r.id AND m.year_month = @yearMonth
        )
      ORDER BY r.day_of_month, r.merchant
    `).all({ yearMonth, start, endExclusive });
    res.json({ month: yearMonth, data: rows });
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

// POST /api/recurring-rules
router.post('/', (req, res) => {
  try {
    const body = normalizeRuleBody(req.body);
    // 비활성 분류·결제수단으로 새 규칙을 만들지 않는다(#677).
    const err = validateRuleBody(body) || startsOnFloorError(req.body, body) || inactiveRefError(db, body);
    if (err) return res.status(400).json({ error: err });
    const c = ruleColumns(body);
    const result = db.prepare(`
      INSERT INTO recurring_rules
        (category_id, merchant, amount, day_of_month, payment_method_id, payment_style, memo,
         freq, interval, starts_on, ends_on, month_of_year)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(c.category_id, c.merchant, c.amount, c.day_of_month, c.payment_method_id,
           c.payment_style, c.memo, c.freq, c.interval, c.starts_on, c.ends_on, c.month_of_year);
    res.status(201).json({ id: result.lastInsertRowid });
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

// PUT /api/recurring-rules/:id
router.put('/:id', numericBody(['is_active']), (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM recurring_rules WHERE id=?').get(req.params.id);
    if (!existing) return res.status(404).json({ error: '찾는 반복 거래 규칙이 없습니다. 이미 삭제됐을 수 있어요.' });

    const body = normalizeRuleBody(req.body, existing);
    // 비활성으로 «바꾸는» 것만 막는다(#677). 기존 규칙을 그대로 고치는 건 된다.
    const err = validateRuleBody(body) || startsOnFloorError(req.body, body, existing) || intervalAnchorError(body, existing) || inactiveRefError(db, body, existing);
    if (err) return res.status(400).json({ error: err });
    const c = ruleColumns(body);
    const result = db.prepare(`
      UPDATE recurring_rules SET category_id=?, merchant=?, amount=?, day_of_month=?,
        payment_method_id=?, payment_style=?, memo=?, is_active=?,
        freq=?, interval=?, starts_on=?, ends_on=?, month_of_year=?
      WHERE id=?
    `).run(c.category_id, c.merchant, c.amount, c.day_of_month, c.payment_method_id,
           c.payment_style, c.memo, req.body.is_active ?? 1,
           c.freq, c.interval, c.starts_on, c.ends_on, c.month_of_year, req.params.id);
    if (result.changes === 0) return res.status(404).json({ error: '찾는 반복 거래 규칙이 없습니다. 이미 삭제됐을 수 있어요.' });
    res.json({ ok: true });
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

// DELETE /api/recurring-rules/:id — 다른 관리 화면(카테고리/결제수단)과 동일하게 소프트 삭제
// 규칙이 따라잡기로 만든 거래(#681). 확인 버튼으로 만든 거래(origin=manual)는 사용자가
// 하나씩 확정한 것이라 넣지 않는다 — 지울지 묻는 대상은 «규칙이 알아서 만든 것» 뿐이다.
function generatedTransactions(ruleId) {
  return db.prepare(`
    SELECT id, amount FROM transactions
    WHERE origin = 'recurring' AND origin_ref_table = 'recurring_rules' AND origin_ref_id = ?
  `).all(ruleId);
}

// GET /api/recurring-rules/:id/delete-preview — 끄기 전에 「만든 거래 N건도 지울까요」 를
// 물을 수 있게 건수와 합계를 준다(#681, ADR 0008 프리뷰 → 확인).
router.get('/:id/delete-preview', (req, res) => {
  try {
    const rule = db.prepare('SELECT id FROM recurring_rules WHERE id=?').get(req.params.id);
    if (!rule) return res.status(404).json({ error: '찾는 반복 거래 규칙이 없습니다. 이미 삭제됐을 수 있어요.' });
    const rows = generatedTransactions(rule.id);
    res.json({
      rule_id: rule.id,
      generated_count: rows.length,
      generated_total: rows.reduce((sum, r) => sum + r.amount, 0),
    });
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

// DELETE /api/recurring-rules/:id?withTransactions=1
//
// 규칙은 지우지 않고 끈다(is_active=0). withTransactions 를 주면 그 규칙이 따라잡기로
// 만든 거래도 함께 지운다(#681) — 예전에는 규칙을 꺼도 거래가 남았고 지울 길이 없었다.
// recurring_occurrences 의 발생 기록은 남기고 연결만 끊는다(거래 단건 삭제와 같은 규칙).
router.delete('/:id', (req, res) => {
  try {
    const withTransactions = req.query.withTransactions === '1' || req.query.withTransactions === 'true';
    const out = db.transaction(() => {
      const result = db.prepare('UPDATE recurring_rules SET is_active=0 WHERE id=?').run(req.params.id);
      if (result.changes === 0) return null;
      if (!withTransactions) return { deleted: 0 };
      const ids = generatedTransactions(Number(req.params.id)).map((r) => r.id);
      if (ids.length) {
        const ph = ids.map(() => '?').join(',');
        db.prepare(`UPDATE recurring_occurrences SET transaction_id = NULL WHERE transaction_id IN (${ph})`).run(...ids);
        db.prepare(`DELETE FROM transactions WHERE id IN (${ph})`).run(...ids);
      }
      return { deleted: ids.length };
    })();
    if (!out) return res.status(404).json({ error: '찾는 반복 거래 규칙이 없습니다. 이미 삭제됐을 수 있어요.' });
    res.json({ ok: true, deleted_transactions: out.deleted });
  } catch (e) {
    serverError(res, e, 'recurringRules');
  }
});

// POST /api/recurring-rules/:id/confirm — body: { month? } — 실제 거래 생성 + 이번 달 처리 완료 기록
router.post('/:id/confirm', (req, res) => {
  try {
    const yearMonth = req.body.month || localYearMonth();
    if (!isRealMonth(yearMonth)) return res.status(400).json({ error: '월 형식이 올바르지 않습니다. 2026-07 처럼 입력해 주세요.' });
    const rule = db.prepare('SELECT * FROM recurring_rules WHERE id=? AND is_active=1').get(req.params.id);
    if (!rule) return res.status(404).json({ error: '찾는 반복 거래 규칙이 없습니다. 이미 삭제됐을 수 있어요.' });

    const date = resolveDate(yearMonth, rule.day_of_month);
    const result = db.transaction(() => {
      const tx = db.prepare(`
        INSERT INTO transactions (date, category_id, amount, payment_method_id, payment_style, merchant, memo)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(date, rule.category_id, rule.amount, rule.payment_method_id, rule.payment_style, rule.merchant, rule.memo);
      db.prepare(`
        INSERT INTO recurring_rule_months (rule_id, year_month, status, transaction_id) VALUES (?, ?, 'created', ?)
      `).run(rule.id, yearMonth, tx.lastInsertRowid);
      return tx.lastInsertRowid;
    })();

    res.status(201).json({ ok: true, transaction_id: result });
  } catch (e) {
    if (errMsg(e).includes('UNIQUE')) {
      return res.status(409).json({ error: '이미 이번 달 처리(생성 또는 건너뛰기)된 규칙입니다.' });
    }
    serverError(res, e, 'recurringRules');
  }
});

// POST /api/recurring-rules/:id/skip — body: { month? } — 거래 생성 없이 이번 달 처리 완료로 기록
router.post('/:id/skip', (req, res) => {
  try {
    const yearMonth = req.body.month || localYearMonth();
    if (!isRealMonth(yearMonth)) return res.status(400).json({ error: '월 형식이 올바르지 않습니다. 2026-07 처럼 입력해 주세요.' });
    const rule = db.prepare('SELECT id FROM recurring_rules WHERE id=? AND is_active=1').get(req.params.id);
    if (!rule) return res.status(404).json({ error: '찾는 반복 거래 규칙이 없습니다. 이미 삭제됐을 수 있어요.' });

    db.prepare(`
      INSERT INTO recurring_rule_months (rule_id, year_month, status) VALUES (?, ?, 'skipped')
    `).run(rule.id, yearMonth);
    res.json({ ok: true });
  } catch (e) {
    if (errMsg(e).includes('UNIQUE')) {
      return res.status(409).json({ error: '이미 이번 달 처리(생성 또는 건너뛰기)된 규칙입니다.' });
    }
    serverError(res, e, 'recurringRules');
  }
});

module.exports = router;
