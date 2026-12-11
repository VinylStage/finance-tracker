'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert');
const { scoreCategories, scoreMerchants } = require('../mcp/resolve');

// 카테고리·가맹점 후보(#745). 확정하지 않고 후보와 ambiguous 를 준다. 합성 데이터만 쓴다.

const CATS = [
  { id: 1, name: '식비', major_type: '변동필수' },
  { id: 2, name: '외식·카페', major_type: '선택지출' },
  { id: 3, name: '통신비', major_type: '고정지출' },
  { id: 4, name: '주류/바', major_type: '선택지출' },
];

describe('A. 카테고리', () => {
  test('A-1. 이름 일치가 별칭보다 앞선다', () => {
    const r = scoreCategories('통신비', CATS);
    assert.equal(r.candidates[0].id, 3);
    assert.equal(r.candidates[0].score, 1);
    assert.equal(r.ambiguous, false);
  });

  test('A-2. «외식비» 는 꼬리말을 떼고 이름 일부로 맞춘다', () => {
    const r = scoreCategories('외식비', CATS);
    assert.equal(r.candidates[0].id, 2);
    assert.ok(r.candidates.some((c) => c.id === 1), '별칭 후보도 남긴다');
    assert.equal(r.ambiguous, false);
  });

  test('A-3. 점수가 비슷하면 확정하지 않는다', () => {
    const r = scoreCategories('밥', CATS);
    assert.deepEqual(r.candidates.map((c) => c.id).sort(), [1, 2]);
    assert.equal(r.ambiguous, true);
  });

  test('A-4. 별칭으로만 맞으면 이유에 묶음을 적는다', () => {
    const r = scoreCategories('술값', CATS);
    assert.equal(r.candidates[0].id, 4);
    assert.match(r.candidates[0].reason, /별칭/);
  });

  test('A-5. 아무것도 안 맞으면 빈 후보 + ambiguous', () => {
    const r = scoreCategories('우주여행', CATS);
    assert.deepEqual(r.candidates, []);
    assert.equal(r.ambiguous, true);
  });

  test('A-6. 가맹점 이력 후보만 있으면 확신 아래라 ambiguous', () => {
    const r = scoreCategories('테스트가게', CATS, [{ categoryId: 1, merchant: '테스트가게', count: 3 }]);
    assert.equal(r.candidates[0].id, 1);
    assert.match(r.candidates[0].reason, /가맹점 '테스트가게' 거래 3건/);
    assert.equal(r.ambiguous, true);
  });

  test('A-7. 저축·수입 분류는 이름 일부로 걸려도 지출 분류보다 뒤로 간다', () => {
    const cats = [...CATS, { id: 5, name: '쇼핑적금', major_type: '저축' }, { id: 6, name: '쇼핑', major_type: '선택지출' }];
    const r = scoreCategories('쇼핑', cats);
    assert.equal(r.candidates[0].id, 6);
    const saving = r.candidates.find((c) => c.id === 5);
    assert.ok(saving.score < 0.85);
    assert.match(saving.reason, /저축 분류라 낮춤/);
    // 이름이 정확히 같으면 낮추지 않는다.
    assert.equal(scoreCategories('쇼핑적금', cats).candidates[0].score, 1);
  });
});

describe('B. 가맹점', () => {
  const M = ['테스트커피 강남점', '테스트커피 역삼점', '스타벅스 테스트점', '버스 테스트'];

  test('B-1. 이름에 들어가면 그 말이 필터 말이다', () => {
    const r = scoreMerchants('테스트커피', M);
    assert.equal(r.term, '테스트커피');
    assert.equal(r.candidates.length, 2);
    assert.equal(r.ambiguous, false);
  });

  test('B-2. 줄임말은 정식 이름으로 바꿔 거른다', () => {
    const r = scoreMerchants('스벅', M);
    assert.equal(r.term, '스타벅스');
    assert.equal(r.candidates[0].merchant, '스타벅스 테스트점');
  });

  test('B-2b. 줄임말이 서비스 이름과 법인명 둘로 저장돼 있으면 둘 다 필터 말이다', () => {
    const r = scoreMerchants('배민', ['배달의민족 테스트', '(주)우아한형제들', '테스트마트']);
    assert.deepEqual(r.terms, ['배달의민족', '우아한형제들']);
    assert.equal(r.candidates.length, 2);
  });

  test('B-3. 글자 순서만 맞으면 후보만 주고 고르지 않는다', () => {
    const r = scoreMerchants('테커', M);
    assert.equal(r.term, null);
    assert.equal(r.ambiguous, true);
    assert.ok(r.candidates.length >= 1);
  });
});
