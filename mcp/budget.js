'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

// 예산 점검(#750). 판정 규칙(80%·100%)은 화면과 **같은 함수**를 쓴다.
//
// 그 함수는 `client/src/lib/budget.js`(#193) 하나뿐이다. 서버·브리지에 사본을 두면 두 곳이
// 따로 낡는다. 클라이언트 패키지는 ESM 이라 CommonJS 인 브리지는 동적 import 로 읽는다.
const BUDGET_LIB = pathToFileURL(path.join(__dirname, '..', 'client', 'src', 'lib', 'budget.js')).href;

let cached = null;
async function loadBudgetStatus() {
  if (!cached) cached = (await import(BUDGET_LIB)).budgetStatus;
  return cached;
}

/**
 * 카테고리 한 줄의 판정과 월말 추정.
 *
 * 월말 추정은 세 덩어리를 **따로** 싣는다. 이미 정해진 지출(오늘 뒤 날짜로 기록된 할부 회차,
 * 반복거래 예정분)과 «지금 속도로 쓰면» 이라는 추세 추정을 섞지 않는다.
 *
 * @param {object} row /summary/budget-projection 의 한 줄
 * @param {{state: string, daysInMonth: number, elapsedDays: number}} meta
 * @param {Function} budgetStatus client/src/lib/budget.js 의 판정 함수
 */
function projectCategory(row, meta, budgetStatus) {
  const budget = Number(row.monthly_budget) || 0;
  const spent = Number(row.spent) || 0;
  const toDate = Number(row.spentToDate) || 0;
  const recorded = Number(row.recordedAhead) || 0;
  const recurring = Number(row.recurringAhead) || 0;
  const status = budgetStatus(spent, budget);
  const remainingDays = Math.max(0, meta.daysInMonth - meta.elapsedDays);

  // 추세는 이번 달에만 있다. 지난달은 끝났고, 다음 달은 쓴 날이 없어 속도를 모른다.
  let trendAhead = null;
  if (meta.state === 'current' && meta.elapsedDays > 0) {
    trendAhead = Math.round((Number(row.trendBase) || 0) / meta.elapsedDays * remainingDays);
  } else if (meta.state === 'past') {
    trendAhead = 0;
  }
  const scheduled = recorded + recurring;
  const projected = trendAhead === null ? null : toDate + scheduled + trendAhead;
  const committed = toDate + scheduled;

  return {
    categoryId: row.id,
    category: row.name,
    majorType: row.major_type,
    budget,
    spent,
    ratio: Math.round(status.ratio * 1000) / 1000,
    level: status.level,
    remaining: status.remaining,
    over: status.over,
    projection: {
      spentToDate: toDate,
      scheduledAhead: { recordedInstallments: recorded, recurring },
      trendAhead,
      projectedMonthEnd: projected,
      projectedLevel: projected === null ? null : budgetStatus(projected, budget).level,
      // 이미 정해진 지출만으로 넘는가. 추세와 무관하게 확실한 초과다.
      committedLevel: budgetStatus(committed, budget).level,
    },
    // 남은 예산 ÷ 남은 날. 정해진 지출은 먼저 뺀다. 이번 달에만 의미가 있다.
    dailyAllowanceLeft: meta.state === 'current' && remainingDays > 0
      ? Math.max(0, Math.floor((budget - committed) / remainingDays))
      : null,
  };
}

const AT_RISK = new Set(['caution', 'over']);

function atRisk(c) {
  return AT_RISK.has(c.level) || AT_RISK.has(c.projection.projectedLevel) || AT_RISK.has(c.projection.committedLevel);
}

module.exports = { loadBudgetStatus, projectCategory, atRisk };
