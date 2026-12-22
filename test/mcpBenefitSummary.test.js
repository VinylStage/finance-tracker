'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { summarizeBenefit } = require('../mcp/benefitSummary');

// rule_json 을 사람이 읽을 요약으로 푸는 순수 함수(#742). 합성 데이터만 쓴다.

const row = (over = {}) => ({
  id: 1, benefit_type: '적립', rate: 1, category_id: null, category_name: null, merchant_pattern: null,
  monthly_cap: null, min_amount: 0, max_amount: null, payment_style: null, card_threshold_tier_id: null,
  rule_json: null, threshold_exempt: 0, unified_cap_exempt: 0, ...over,
});

const TIERS = [
  { id: 10, min_spend: 300000, rate: null, label: '30만 이상', monthly_cap: 10000 },
  { id: 11, min_spend: 600000, rate: null, label: '60만 이상', monthly_cap: 25000 },
];

describe('A. 요율형', () => {
  test('A-1. 규칙이 없으면 rate 컬럼으로 읽는다(앱 계산과 같다)', () => {
    const s = summarizeBenefit(row({ rate: 1.5 }));
    assert.equal(s.kind, 'rate');
    assert.equal(s.rate, 1.5);
    assert.deepEqual(s.itemCaps, []);
    assert.deepEqual(s.cardMonthlyCap, []);
    assert.match(s.summary, /^모든 결제: 적립 1\.5%\./);
    assert.match(s.summary, /전월실적을 채운 달에만/);
  });

  test('A-2. 깨진 rule_json 은 없는 것으로 보고 rate 컬럼으로 되돌아간다', () => {
    const s = summarizeBenefit(row({ rate: 2, rule_json: '{not json' }));
    assert.equal(s.kind, 'rate');
    assert.equal(s.rate, 2);
  });

  test('A-3. 대상·조건을 모두 문장에 싣는다', () => {
    const s = summarizeBenefit(row({
      category_name: '테스트 식비', merchant_pattern: '테스트마트', min_amount: 10000, max_amount: 100000,
      payment_style: '일시불', threshold_exempt: 1,
      rule_json: JSON.stringify({ kind: 'rate', rate: 3, when: { overseas: true, dates: ['10-01', '06-06'] } }),
    }));
    assert.equal(s.conditions.overseas, true);
    assert.deepEqual(s.conditions.dates, ['10-01', '06-06']);
    assert.equal(s.conditions.thresholdExempt, true);
    for (const re of [/'테스트 식비' 분류/, /'테스트마트' 포함/, /적립 3%/, /10,000원 이상/, /100,000원 미만/,
      /일시불만/, /해외결제만/, /10-01, 06-06/, /전월실적과 무관하게/]) {
      assert.match(s.summary, re);
    }
  });
});

describe('B. 한도 두 층', () => {
  test('B-1. 항목 한도(caps)와 카드 통합 한도(구간)를 나눠 싣는다', () => {
    const s = summarizeBenefit(row({
      rule_json: JSON.stringify({ kind: 'rate', rate: 5, caps: [{ window: 'transaction', amount: 4000 }, { window: 'month', count: 1 }] }),
    }), TIERS);
    assert.deepEqual(s.itemCaps.map((c) => [c.window, c.amount && c.amount.value, c.count]),
      [['transaction', 4000, null], ['month', null, 1]]);
    assert.deepEqual(s.cardMonthlyCap.map((c) => [c.tier, c.amount.value]), [['30만 이상', 10000], ['60만 이상', 25000]]);
    assert.match(s.summary, /항목 한도: 건당 4,000원까지, 한 달 1회까지\./);
    assert.match(s.summary, /카드 월 통합 한도: '30만 이상' 구간 10,000원, '60만 이상' 구간 25,000원/);
  });

  test('B-2. 구간에 걸린 줄은 그 구간의 통합 한도만 싣는다', () => {
    const s = summarizeBenefit(row({ card_threshold_tier_id: 11 }), TIERS);
    assert.equal(s.conditions.thresholdTier, '60만 이상');
    assert.deepEqual(s.cardMonthlyCap.map((c) => c.amount.value), [25000]);
    assert.match(s.summary, /'60만 이상' 일 때만/);
  });

  test('B-3. 옛 monthly_cap 컬럼은 항목 월 한도이자 통합 한도 폴백이다(앱 계산 그대로)', () => {
    const s = summarizeBenefit(row({ monthly_cap: 3000 }));
    assert.deepEqual(s.itemCaps.map((c) => [c.window, c.amount.value]), [['month', 3000]]);
    assert.deepEqual(s.cardMonthlyCap.map((c) => [c.tier, c.amount.value]), [[null, 3000]]);
  });

  test('B-4. 선언에 month 창이 있으면 옛 컬럼을 항목 한도로 더하지 않는다', () => {
    const s = summarizeBenefit(row({
      monthly_cap: 3000,
      rule_json: JSON.stringify({ kind: 'rate', rate: 1, caps: [{ window: 'month', amount: 5000 }] }),
    }));
    assert.deepEqual(s.itemCaps.map((c) => [c.window, c.amount.value]), [['month', 5000]]);
  });

  test('B-5. 통합 한도 밖인 줄은 2층이 없다', () => {
    const s = summarizeBenefit(row({ unified_cap_exempt: 1 }), TIERS);
    assert.deepEqual(s.cardMonthlyCap, []);
    assert.equal(s.unifiedCapExempt, true);
    assert.match(s.summary, /통합 한도 밖/);
  });
});

describe('C. 다른 유형', () => {
  test('C-1. 월 정액형은 구간별 정액을 하한 순으로 싣고 요율은 없다', () => {
    const s = summarizeBenefit(row({
      rate: 0,
      rule_json: JSON.stringify({ kind: 'flat_monthly', tiers: [{ min_spend: 500000, amount: 5000 }, { min_spend: 300000, amount: 3000 }] }),
    }));
    assert.equal(s.kind, 'flat_monthly');
    assert.equal(s.rate, null);
    assert.deepEqual(s.flatTiers.map((t) => [t.minSpend.value, t.amount.value]), [[300000, 3000], [500000, 5000]]);
    assert.match(s.summary, /월 정액 적립: 전월 300,000원 이상이면 3,000원, 전월 500,000원 이상이면 5,000원/);
  });

  test('C-2. 모르는 유형은 0원으로 잡힌다고 밝힌다', () => {
    const s = summarizeBenefit(row({ rule_json: JSON.stringify({ kind: 'package' }) }));
    assert.equal(s.kind, 'package');
    assert.match(s.summary, /모르는 혜택 유형\(package\)/);
  });

  test('C-3. 메모는 내보내지 않는다', () => {
    const s = summarizeBenefit(row({ memo: '비밀' }));
    assert.equal('memo' in s, false);
    assert.doesNotMatch(JSON.stringify(s), /비밀/);
  });
});
