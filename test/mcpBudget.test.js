'use strict';
const { test, describe, before } = require('node:test');
const assert = require('node:assert');
const { loadBudgetStatus, projectCategory, atRisk } = require('../mcp/budget');

// 예산 점검(#750) 계산. 판정 함수는 화면이 쓰는 client/src/lib/budget.js 를 그대로 불러 쓴다.

const CURRENT = { state: 'current', daysInMonth: 30, elapsedDays: 10 };
const PAST = { state: 'past', daysInMonth: 31, elapsedDays: 31 };
const FUTURE = { state: 'future', daysInMonth: 28, elapsedDays: 0 };

function row(over = {}) {
  return {
    id: 1, name: '테스트분류', major_type: '변동지출', monthly_budget: 100000,
    spent: 0, spentToDate: 0, recordedAhead: 0, recurringAhead: 0, trendBase: 0, ...over,
  };
}

describe('mcp/budget', () => {
  let budgetStatus;
  before(async () => {
    budgetStatus = await loadBudgetStatus();
  });

  test('판정 함수는 화면의 규칙 그대로다(80% 미만 normal, 80~100% caution, 100% 초과 over)', () => {
    const level = (spent) => projectCategory(row({ spent, spentToDate: spent }), PAST, budgetStatus).level;
    assert.equal(level(79999), 'normal');
    assert.equal(level(80000), 'caution');
    assert.equal(level(100000), 'caution');
    assert.equal(level(100001), 'over');
  });

  test('loadBudgetStatus 는 같은 함수를 돌려준다(한 번만 읽는다)', async () => {
    assert.equal(await loadBudgetStatus(), budgetStatus);
  });

  test('이번 달: 정해진 지출과 추세를 나눠 싣고, 하루 쓸 돈은 정해진 지출을 먼저 뺀다', () => {
    const c = projectCategory(row({
      spent: 40000, spentToDate: 30000, recordedAhead: 10000, recurringAhead: 5000, trendBase: 20000,
    }), CURRENT, budgetStatus);
    assert.equal(c.projection.spentToDate, 30000);
    assert.deepEqual(c.projection.scheduledAhead, { recordedInstallments: 10000, recurring: 5000 });
    // 20000 / 10일 × 남은 20일
    assert.equal(c.projection.trendAhead, 40000);
    assert.equal(c.projection.projectedMonthEnd, 30000 + 15000 + 40000);
    assert.equal(c.projection.projectedLevel, 'caution');
    assert.equal(c.projection.committedLevel, 'normal');
    // (100000 - 45000) / 20
    assert.equal(c.dailyAllowanceLeft, 2750);
    assert.equal(c.level, 'normal');
  });

  test('이번 달: 정해진 지출만으로 넘으면 committedLevel 이 over 이고 하루 쓸 돈은 0 이다', () => {
    const c = projectCategory(row({
      spent: 90000, spentToDate: 50000, recordedAhead: 40000, recurringAhead: 20000,
    }), CURRENT, budgetStatus);
    assert.equal(c.level, 'caution');
    assert.equal(c.projection.committedLevel, 'over');
    assert.equal(c.dailyAllowanceLeft, 0);
    assert.equal(atRisk(c), true);
  });

  test('지난달: 추세 0, 하루 쓸 돈 없음, 추정 = 쓴 돈', () => {
    const c = projectCategory(row({ spent: 50000, spentToDate: 50000, trendBase: 50000 }), PAST, budgetStatus);
    assert.equal(c.projection.trendAhead, 0);
    assert.equal(c.projection.projectedMonthEnd, 50000);
    assert.equal(c.dailyAllowanceLeft, null);
    assert.equal(atRisk(c), false);
  });

  test('다음 달: 추세는 모른다(null), 정해진 지출만으로 판정한다', () => {
    const c = projectCategory(row({ spent: 85000, recordedAhead: 85000, recurringAhead: 0 }), FUTURE, budgetStatus);
    assert.equal(c.projection.trendAhead, null);
    assert.equal(c.projection.projectedMonthEnd, null);
    assert.equal(c.projection.projectedLevel, null);
    assert.equal(c.projection.committedLevel, 'caution');
    assert.equal(c.dailyAllowanceLeft, null);
    assert.equal(atRisk(c), true);
  });

  test('이번 달 첫날 전(지난 날 0)이면 추세를 내지 않는다', () => {
    const c = projectCategory(row(), { state: 'current', daysInMonth: 30, elapsedDays: 0 }, budgetStatus);
    assert.equal(c.projection.trendAhead, null);
  });

  test('남은 날이 0 이면 하루 쓸 돈은 없다', () => {
    const c = projectCategory(row({ spent: 1000, spentToDate: 1000, trendBase: 1000 }), { state: 'current', daysInMonth: 30, elapsedDays: 30 }, budgetStatus);
    assert.equal(c.projection.trendAhead, 0);
    assert.equal(c.dailyAllowanceLeft, null);
  });

  test('비율은 소수 셋째 자리로 자른다', () => {
    const c = projectCategory(row({ spent: 33333, spentToDate: 33333 }), PAST, budgetStatus);
    assert.equal(c.ratio, 0.333);
  });
});
