'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const rec = require('../mcp/recommend');

// 대화형 카드 추천(#747)의 순수 함수. 합성 데이터만 쓴다.

const CATS = [
  { id: 1, name: '마트', major_type: '필수지출' },
  { id: 2, name: '온라인 쇼핑', major_type: '선택지출' },
  { id: 3, name: '교통', major_type: '필수지출' },
  { id: 4, name: '외식', major_type: '선택지출' },
  { id: 5, name: '쇼핑 저축', major_type: '저축' },
  { id: 6, name: '쇼핑·의류', major_type: '선택지출' },
];

describe('A. 말 조각과 해외 여부', () => {
  test('A-1. 숫자·질문 말은 빼고, 조사를 뗀 말도 후보로 둔다', () => {
    const t = rec.purchaseTokens('테스트마트에서 20만원 장보기 어느 카드?');
    assert.ok(t.includes('테스트마트에서'));
    assert.ok(t.includes('테스트마트'));
    assert.ok(t.includes('장보기'));
    assert.ok(!t.some((x) => /\d/.test(x)));
    assert.ok(!t.includes('어느'));
    assert.ok(!t.includes('카드'));
  });

  test('A-1b. 숫자가 든 가맹점 이름은 남기고 금액·개월 수만 뺀다', () => {
    const t = rec.purchaseTokens('테스트25 편의점 3만원에 3개월 10,000원');
    assert.ok(t.includes('테스트25'));
    assert.ok(!t.some((x) => /만원|개월|10,000/.test(x)));
    assert.deepEqual(rec.purchaseTokens('3개월 할부로 테스트25'), ['테스트25']);
  });

  test('A-2. 해외 말이 있으면 그 말을 돌려준다', () => {
    assert.equal(rec.detectOverseas('해외직구 신발'), '해외');
    assert.equal(rec.detectOverseas('Amazon 책'), 'amazon');
    assert.equal(rec.detectOverseas('동네 마트'), null);
  });
});

describe('B. 가맹점 고르기', () => {
  const MERCHANTS = ['테스트마트 본점', '테스트마트 2호점', '다른가게'];

  test('B-1. 저장된 이름이 있으면 그 이름을, 분류 말은 가맹점 후보에서 뺀다', () => {
    const m = rec.pickMerchant(rec.purchaseTokens('테스트마트 본점 장보기'), MERCHANTS, CATS);
    assert.equal(m.stored, '테스트마트 본점');
    assert.notEqual(m.token, '장보기');
  });

  test('B-2. 같은 점수의 다른 가맹점이 여럿이면 ambiguous', () => {
    const m = rec.pickMerchant(['테스트마트'], MERCHANTS, CATS);
    assert.equal(m.ambiguous, true);
  });

  test('B-2b. 해외 단서 말은 가맹점 후보가 아니다', () => {
    const m = rec.pickMerchant(rec.purchaseTokens('테스트몰 해외직구'), MERCHANTS, CATS);
    assert.equal(m.token, '테스트몰');
    const n = rec.pickMerchant(rec.purchaseTokens('테스트25 장보기'), ['테스트25 1호점'], CATS);
    assert.equal(n.stored, '테스트25 1호점');
  });

  test('B-3. 저장된 가맹점이 없으면 stored 는 null 이고 말 그대로 쓴다', () => {
    const m = rec.pickMerchant(rec.purchaseTokens('새가게 장보기'), MERCHANTS, CATS);
    assert.equal(m.stored, null);
    assert.equal(m.token, '새가게');
  });
});

describe('C. 분류 정하기', () => {
  const words = (text) => rec.scoreCategoryTokens(rec.purchaseTokens(text), CATS);

  test('C-1. 사용자가 고른 분류가 가장 먼저다', () => {
    const d = rec.decideCategory({ givenId: 3, words: words('장보기'), categories: CATS });
    assert.equal(d.categoryId, 3);
    assert.equal(d.confidence, '높음');
  });

  test('C-2. 가맹점 지난 분류와 말이 같으면 높음', () => {
    const d = rec.decideCategory({
      history: { categoryId: 1, confidence: '완전일치' }, words: words('장보기'), categories: CATS,
    });
    assert.equal(d.categoryId, 1);
    assert.equal(d.confidence, '높음');
  });

  test('C-3. 가맹점 지난 분류와 말이 다르면 가맹점 쪽을 쓰고 낮음 + 말의 분류를 대안으로', () => {
    const d = rec.decideCategory({
      history: { categoryId: 2, confidence: '완전일치' }, words: words('장보기'), categories: CATS,
    });
    assert.equal(d.categoryId, 2);
    assert.equal(d.confidence, '낮음');
    assert.deepEqual(d.alternativeIds, [1]);
  });

  test('C-4. 말만 뚜렷하면 중, 아무것도 없으면 없음', () => {
    assert.equal(rec.decideCategory({ words: words('교통'), categories: CATS }).confidence, '중');
    const none = rec.decideCategory({ words: words('ㅁㄴㅇ'), categories: CATS });
    assert.equal(none.categoryId, null);
    assert.equal(none.confidence, '없음');
  });

  test('C-5. 말이 모호하면 낮음이고 나머지 후보가 대안이다', () => {
    const d = rec.decideCategory({ words: words('쇼핑'), categories: CATS });
    assert.equal(d.confidence, '낮음');
    assert.ok(d.alternativeIds.length >= 1);
    assert.ok(!d.alternativeIds.includes(d.categoryId));
  });
});

describe('D. 카드별 설명', () => {
  const th = { spend: 100000, required: 300000, met: false, shortfall: 200000, period: { from: '2026-01-01', to: '2026-01-31' } };

  test('D-1. 실적 미달이면 이유와 부족액을 낸다', () => {
    const e = rec.explainCard({ benefit: 0, applied: { id: 9 }, thresholdUnmet: true, skipped: [] }, th, new Map([[9, '마트 5% 할인']]), '2026-02');
    assert.equal(e.appliedRule, '마트 5% 할인');
    assert.match(e.reason, /전월실적 미달/);
    assert.match(e.thresholdStatus, /200,000원 부족/);
    assert.match(e.thresholdStatus, /2026-01 달력월/);
  });

  test('D-2. 한도를 다 썼으면 어느 한도인지 말한다', () => {
    const e = rec.explainCard({ benefit: 0, applied: { id: 1 }, capped: true, cappedBy: 'card-monthly', skipped: [] }, null);
    assert.match(e.reason, /통합 한도를 이미 다 썼다/);
  });

  test('D-3. 맞는 혜택이 없으면 걸러진 이유를 모아 말한다', () => {
    const e = rec.explainCard({ benefit: 0, applied: null, skipped: [{ id: 1, reason: 'below-min-amount' }, { id: 2, reason: 'overseas-only' }] }, null);
    assert.match(e.reason, /최소 결제액/);
    assert.match(e.reason, /해외결제 전용/);
    const none = rec.explainCard({ benefit: 0, applied: null, skipped: [{ id: 1, reason: 'no-match' }] }, null);
    assert.match(none.reason, /맞는 혜택 규칙이 없다/);
  });

  test('D-4. 혜택이 있는데 한도에 일부 잘렸으면 reason 없이 caveat 으로', () => {
    const e = rec.explainCard({ benefit: 1000, applied: { id: 1 }, capped: true, cappedBy: 'item-month', skipped: [] }, { ...th, met: true, shortfall: 0 });
    assert.equal(e.reason, null);
    assert.match(e.caveats[0], /월 한도/);
    assert.match(e.thresholdStatus, /충족/);
  });

  test('D-5. 실적 조건 없는 카드', () => {
    assert.equal(rec.thresholdText({ required: null, met: true }), '전월실적 조건이 없다');
  });

  test('D-6. 기준액 없이 구간만 있는 카드가 미달 구간이면 미달이라고 말한다', () => {
    const text = rec.thresholdText({
      required: null, met: false, spend: 0, nextTier: { label: '30만 이상' }, toNextTier: 300000,
      period: { from: '2026-01-01', to: '2026-01-31' },
    }, '2026-02');
    assert.match(text, /미달 구간/);
    assert.match(text, /30만 이상/);
    assert.match(text, /300,000원/);
    assert.match(rec.thresholdText({ required: null, met: true, tier: { label: '30만 이상' } }, '2026-02'), /구간 «30만 이상»/);
  });
});

describe('E. 실적을 채우는 결제와 할부 정책', () => {
  const rows = [
    { cardProductId: 1, issuer: 'A', productName: '카드1', isActive: true, met: false, threshold: 300000, shortfall: 50000 },
    { cardProductId: 2, issuer: 'B', productName: '카드2', isActive: true, met: false, threshold: 300000, shortfall: 250000 },
    { cardProductId: 3, issuer: 'C', productName: '카드3', isActive: true, met: true, threshold: 300000, shortfall: 0, nextTier: { label: '50만 이상' }, toNextTier: 80000 },
    { cardProductId: 4, issuer: 'D', productName: '카드4', isActive: false, met: false, threshold: 300000, shortfall: 10000 },
    { cardProductId: 5, issuer: 'E', productName: '카드5', isActive: true, met: false, threshold: null, shortfall: 0, nextTier: { label: '10만 이상' }, toNextTier: 100000 },
  ];

  test('E-1. 이 결제로 실적을 채우거나 구간이 오르는 활성 카드만 정보로 낸다', () => {
    const out = rec.alsoConsiderOf(rows, 100000, '2026-03');
    assert.deepEqual(out.map((o) => [o.cardProductId, o.kind]), [[1, 'meets-threshold'], [3, 'next-tier'], [5, 'meets-tier']]);
    assert.match(out[0].text, /2026-03 혜택/);
  });

  test('E-2. 할부 정책 문장', () => {
    assert.equal(rec.installmentText({ policy_type: '무이자', annual_rate: 0 }, 3).note, '3개월 무이자');
    assert.match(rec.installmentText({ policy_type: '유이자', annual_rate: 15.5 }, 6).note, /연 15.5%/);
    assert.equal(rec.installmentText(null, 6).policy, null);
  });
});
