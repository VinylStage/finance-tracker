'use strict';
const { occurrencesBetween } = require('./recurrence');
const { runAs } = require('../utils/auditContext');
const { localYMD } = require('../utils/date');

// 서버 기동 시점에 "마지막으로 처리한 날 이후 지금까지" 를 메운다(#279).
//
// 이 앱은 사용자가 열 때만 프로세스가 산다. 상시 구동 전제의 스케줄러는 이
// 배포 형태에서 동작하지 않으므로 기동 시점 따라잡기 방식을 쓴다.
//
// 상한을 두지 않는다. 공백이 길어도 규칙대로 전부 만든다 — 사용자가 규칙으로
// 이미 의사를 밝혔는데 "156건을 만들까요" 를 되묻는 것은 규칙의 취지를 없앤다.
//
// 멱등성 근거는 recurring_occurrences 의 UNIQUE(rule_id, occurred_on) 이다.
// 애플리케이션에서 "이미 있나 확인 후 삽입" 하면 확인과 삽입 사이에 경쟁이
// 생긴다. INSERT OR IGNORE 로 DB 가 판정하게 하고, 실제로 들어간 건에 대해서만
// 거래를 만든다.


function localToday() {
  return localYMD();
}

// 두 날짜 문자열 중 늦은 쪽 / 이른 쪽. 'YYYY-MM-DD' 는 사전순 비교가 곧 시간순이다.
function maxDate(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}
function minDate(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a < b ? a : b;
}

// 규칙 하나가 이번 기동에서 메워야 할 구간.
//
// from 은 last_run_on 을 그대로 쓴다(하루 더하지 않는다). 그날 이미 만든 발생일은
// UNIQUE 가 걸러내므로 안전하고, 하루를 더하면 last_run_on 당일에 생겼어야 할
// 발생을 놓칠 수 있다.
function windowFor(rule, today) {
  const from = maxDate(rule.last_run_on, rule.starts_on) || rule.starts_on || today;
  const to = minDate(today, rule.ends_on);
  return { from, to };
}

// 활성 규칙만 대상이다. is_active=0 인 규칙을 다시 켤 때 공백을 어떻게 할지는
// 시스템이 정하지 않고 사용자에게 묻는다(#279 확정) — 여기서는 꺼진 규칙을
// 그냥 건너뛴다.
const SELECT_ACTIVE = `
  SELECT id, category_id, merchant, amount, payment_method_id, payment_style, memo,
         day_of_month, freq, interval, starts_on, ends_on, month_of_year, last_run_on
  FROM recurring_rules
  WHERE is_active = 1
`;

const INSERT_OCCURRENCE = `
  INSERT OR IGNORE INTO recurring_occurrences (rule_id, occurred_on, status)
  VALUES (?, ?, 'created')
`;

const INSERT_TX = `
  INSERT INTO transactions
    (date, category_id, amount, payment_method_id, payment_style, merchant, memo,
     origin, origin_ref_table, origin_ref_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'recurring', 'recurring_rules', ?)
`;

const LINK_OCCURRENCE = `
  UPDATE recurring_occurrences SET transaction_id = ? WHERE rule_id = ? AND occurred_on = ?
`;

const TOUCH_RULE = `UPDATE recurring_rules SET last_run_on = ? WHERE id = ?`;

// 월 단위로 이미 처리한 회차. `POST /:id/confirm` 과 `/:id/skip` 이 여기 쓴다.
//
// **따라잡기가 이 표를 안 보면 두 가지가 깨진다**(#498 에서 실측).
//   1. `confirm` 으로 만든 달을 따라잡기가 **또 만든다** — 같은 달 거래가 2건
//   2. `skip` 으로 건너뛴 달을 따라잡기가 **만들어 버린다** — 사용자가 명시적으로
//      "이번 달은 넘긴다" 고 했는데 앱이 무시하는 셈이다
//
// 두 경로가 서로 다른 표(`recurring_occurrences` / `recurring_rule_months`)를
// 쓰는 것이 원인이다. 표를 합치는 것이 더 깨끗하지만 그건 데이터 이행이 필요하다 —
// 여기서는 **따라잡기가 양쪽을 다 보게** 해서 증상을 먼저 막는다.
const SELECT_HANDLED_MONTHS = `
  SELECT year_month FROM recurring_rule_months WHERE rule_id = ?
`;

// 기동 시 1회 실행한다. 반환값은 요약이며, 화면이 "무엇이 새로 생겼는지" 를
// 알리는 데 쓴다(#280).
//
// 전체를 한 트랜잭션으로 묶는다. 중간에 실패해 부분만 남으면 다음 기동 때
// last_run_on 과 실제 생성분이 어긋나 상태가 애매해진다.
function runCatchup(db, options = {}) {
  const today = options.today || localToday();

  const rules = db.prepare(SELECT_ACTIVE).all();
  if (rules.length === 0) {
    return { created: 0, skipped: 0, rules: 0, today, details: [] };
  }

  const insertOcc = db.prepare(INSERT_OCCURRENCE);
  const insertTx = db.prepare(INSERT_TX);
  const linkOcc = db.prepare(LINK_OCCURRENCE);
  const touch = db.prepare(TOUCH_RULE);
  const handledMonths = db.prepare(SELECT_HANDLED_MONTHS);

  const apply = db.transaction(() => {
    let created = 0;
    let skipped = 0;
    const details = [];

    for (const rule of rules) {
      const { from, to } = windowFor(rule, today);
      if (!from || !to || from > to) {
        touch.run(today, rule.id);
        continue;
      }

      const dates = occurrencesBetween(rule, from, to);
      let ruleCreated = 0;

      // 화면에서 이미 처리한 달(생성·건너뛰기)은 건드리지 않는다.
      const handled = new Set(
        handledMonths.all(rule.id).map((r) => r.year_month)
      );

      for (const date of dates) {
        if (handled.has(date.slice(0, 7))) { skipped++; continue; }
        // DB 가 중복을 판정한다. changes 가 0 이면 이미 처리된 발생일이다.
        const res = insertOcc.run(rule.id, date);
        if (res.changes === 0) { skipped++; continue; }

        const tx = insertTx.run(
          date, rule.category_id, rule.amount, rule.payment_method_id,
          rule.payment_style || '일시불', rule.merchant, rule.memo, rule.id
        );
        linkOcc.run(tx.lastInsertRowid, rule.id, date);
        created++;
        ruleCreated++;
      }

      touch.run(today, rule.id);
      if (ruleCreated > 0) {
        details.push({ rule_id: rule.id, merchant: rule.merchant, created: ruleCreated });
      }
    }

    return { created, skipped, rules: rules.length, today, details };
  });

  // 사용자가 지시하지 않은 쓰기다. actor 를 system 으로 남겨야 실행취소가
  // 사용자의 마지막 작업을 되돌린다(#298).
  return runAs('system', apply);
}

// ─────────────────────────────────────────────────────────────────────────
// 꺼둔 규칙을 다시 켤 때 무엇이 생기는지 먼저 보여준다(#489)
//
// `SELECT_ACTIVE` 주석이 «다시 켤 때 공백을 어떻게 할지는 시스템이 정하지 않고
// 사용자에게 묻는다(#279 확정)» 고 적어 뒀는데, **묻는 경로가 없었다.** 규칙을 다시
// 켜면 다음 기동의 따라잡기가 꺼져 있던 구간을 규칙대로 채운다. 사용자는 그 사이
// 거래가 생기는 것을 고른 적이 없고, 되돌린 순간에는 아무 일도 없으므로 다음 기동
// 때까지 눈치채지도 못한다.
//
// 그래서 «프리뷰 → 확인 → 실행» 을 붙인다(CLAUDE.md 의 대량 변경 규칙).
// 이 함수는 **DB 를 바꾸지 않는다.**
//
// 판정 규칙은 `runCatchup` 과 같아야 한다 — 여기서 보여준 것과 실제로 생기는 것이
// 다르면 프리뷰가 거짓이 된다. 그래서 같은 `windowFor` · `occurrencesBetween` ·
// 같은 «이미 처리한 달» 판정을 쓴다.
const SELECT_ONE_RULE = `
  SELECT id, category_id, merchant, amount, payment_method_id, payment_style, memo,
         day_of_month, freq, interval, starts_on, ends_on, month_of_year, last_run_on, is_active
  FROM recurring_rules WHERE id = ?
`;

const SELECT_OCC_DATES = `
  SELECT occurred_on FROM recurring_occurrences WHERE rule_id = ?
`;

/**
 * 규칙을 다시 켰을 때 따라잡기가 만들 발생일을 미리 센다. DB 를 바꾸지 않는다.
 *
 * @returns {null|{ruleId, merchant, amount, from, to, today, dates: string[], count, totalAmount, alreadyActive}}
 */
function reactivationPreview(db, ruleId, options = {}) {
  const today = options.today || localToday();
  const rule = db.prepare(SELECT_ONE_RULE).get(ruleId);
  if (!rule) return null;

  const { from, to } = windowFor(rule, today);

  // 구간이 성립하지 않으면 생길 것이 없다. 빈 목록을 내되 이유가 드러나게 from/to 는 싣는다.
  const dates = (!from || !to || from > to) ? [] : occurrencesBetween(rule, from, to);

  // 화면에서 이미 처리한 달과, 이미 만들어진 발생일을 뺀다. 이 둘을 안 빼면
  // 프리뷰가 실제보다 많이 세어 «이만큼 생깁니다» 가 거짓이 된다.
  const handled = new Set(db.prepare(SELECT_HANDLED_MONTHS).all(ruleId).map((r) => r.year_month));
  const existing = new Set(db.prepare(SELECT_OCC_DATES).all(ruleId).map((r) => r.occurred_on));

  const pending = dates.filter((d) => !handled.has(d.slice(0, 7)) && !existing.has(d));

  return {
    ruleId: rule.id,
    merchant: rule.merchant,
    amount: rule.amount,
    from,
    to,
    today,
    dates: pending,
    count: pending.length,
    totalAmount: pending.length * rule.amount,
    // 이미 켜져 있는 규칙에도 답을 낸다 — 화면이 «켜는 중» 이 아니라 «지금 켜면» 을
    // 물을 수도 있고, 켜져 있는데 프리뷰가 비면 그것도 사실이다.
    alreadyActive: rule.is_active === 1,
  };
}

// 다시 켜는 방식. 사용자가 고른다(#489).
//
//   all       공백을 그대로 채운다. last_run_on 을 건드리지 않는다
//   from-now  공백을 버린다. last_run_on 을 오늘로 밀어 따라잡기가 지나간 구간을 안 본다
//   from-date 적용 시작일을 바꿔 그 날부터 재개한다. starts_on 과 last_run_on 을 함께 옮긴다
const REACTIVATE_MODES = ['all', 'from-now', 'from-date'];

/**
 * 규칙을 다시 켠다. **거래를 만들지 않는다** — 다음 따라잡기가 무엇을 볼지만 정한다.
 *
 * `from-date` 는 `starts_on` 을 옮기므로 규칙의 정의가 바뀐다. 그 앞의 발생일은
 * 따라잡기 대상에서 영구히 빠진다.
 */
function reactivateRule(db, ruleId, { mode, startsOn, today: todayOpt } = {}) {
  const today = todayOpt || localToday();
  if (!REACTIVATE_MODES.includes(mode)) {
    return { ok: false, error: `모르는 재개 방식입니다: ${mode}` };
  }
  const rule = db.prepare(SELECT_ONE_RULE).get(ruleId);
  if (!rule) return { ok: false, error: '규칙을 찾을 수 없습니다.' };

  if (mode === 'from-date') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startsOn || ''))) {
      return { ok: false, error: '재개할 날짜를 YYYY-MM-DD 로 보내 주세요.' };
    }
  }

  const apply = db.transaction(() => {
    if (mode === 'all') {
      db.prepare('UPDATE recurring_rules SET is_active = 1 WHERE id = ?').run(ruleId);
    } else if (mode === 'from-now') {
      // 오늘로 밀면 `windowFor` 의 from 이 오늘이 되어 지나간 구간이 대상에서 빠진다.
      db.prepare('UPDATE recurring_rules SET is_active = 1, last_run_on = ? WHERE id = ?')
        .run(today, ruleId);
    } else {
      // 적용 시작일을 옮긴다. last_run_on 도 같이 옮겨야 그 앞을 다시 안 본다.
      db.prepare('UPDATE recurring_rules SET is_active = 1, starts_on = ?, last_run_on = ? WHERE id = ?')
        .run(startsOn, startsOn, ruleId);
    }
    return { ok: true, mode, ruleId, today };
  });

  return apply();
}

// 기동 시 1회 실행한 결과를 화면이 나중에 가져간다. 라우트가 서버 파일의
// 지역 변수를 들여다보지 않도록 여기에 둔다.
let lastSummary = { created: 0, skipped: 0, rules: 0, details: [], error: null };

/**
 * 아직 저장하지 않은 규칙을 만들면 따라잡기가 몇 건을 만들지 센다(#744). DB 를 모른다.
 *
 * 새 규칙은 last_run_on·처리한 달·발생 기록이 없으므로 `windowFor` 와
 * `occurrencesBetween` 만으로 `runCatchup` 과 같은 답이 나온다. 판정을 따로 쓰면
 * 프리뷰가 센 수와 실제로 생긴 수가 갈린다.
 */
function newRulePreview(rule, options = {}) {
  const today = options.today || localToday();
  const { from, to } = windowFor({ ...rule, last_run_on: null }, today);
  const dates = (!from || !to || from > to) ? [] : occurrencesBetween(rule, from, to);
  return { from, to, today, dates, count: dates.length, totalAmount: dates.length * (Number(rule.amount) || 0) };
}

function setLastCatchupSummary(summary) { lastSummary = summary; }
function getLastCatchupSummary() { return { ...lastSummary }; }

module.exports = { runCatchup, reactivationPreview, reactivateRule, newRulePreview, REACTIVATE_MODES, windowFor, localToday, setLastCatchupSummary, getLastCatchupSummary };
