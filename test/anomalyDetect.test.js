'use strict';
const test = require('node:test');
const assert = require('node:assert');
const {
  detectAnomalies, SPIKE_RATIO, MIN_HISTORY, LARGE_AMOUNT, STABLE_RUN,
} = require('../src/services/anomalyDetect');

// 이상거래 탐지(#749) 경계. 임계값을 바꾸면 이 테스트가 깨져야 한다.

let nextId = 1;
const tx = (date, amount, merchant = '테스트가게', extra = {}) => ({ id: nextId++, date, amount, merchant, ...extra });
const kinds = (rows, opts) => detectAnomalies(rows, opts).map((a) => a.kind);

test('기본 임계값은 문서와 같다', () => {
  assert.equal(SPIKE_RATIO, 3);
  assert.equal(MIN_HISTORY, 4);
  assert.equal(LARGE_AMOUNT, 200000);
  assert.equal(STABLE_RUN, 3);
});

function history(n, amounts) {
  return amounts.slice(0, n).map((a, i) => tx(`2026-01-${String(i + 1).padStart(2, '0')}`, a));
}

test('금액 급증: 중앙값의 정확히 3배면 잡고, 바로 아래면 안 잡는다', () => {
  const base = history(4, [10000, 10000, 12000, 8000]); // 중앙값 10,000
  assert.deepEqual(kinds([...base, tx('2026-02-01', 30000)], { kinds: ['amount_spike'] }), ['amount_spike']);
  assert.deepEqual(kinds([...base, tx('2026-02-01', 29999)], { kinds: ['amount_spike'] }), []);
});

test('금액 급증: 이전 결제가 4회 미만이면 판정하지 않는다', () => {
  const base = history(3, [10000, 10000, 10000]);
  assert.deepEqual(kinds([...base, tx('2026-02-01', 100000)], { kinds: ['amount_spike'] }), []);
});

test('금액 급증 근거에 중앙값·배수·표본 수를 싣는다', () => {
  const base = history(4, [10000, 10000, 10000, 10000]);
  const [a] = detectAnomalies([...base, tx('2026-02-01', 70000)], { kinds: ['amount_spike'] });
  assert.deepEqual(a.evidence, { median: 10000, thisAmount: 70000, ratio: 7, samples: 4 });
  assert.equal(a.severity, 'high');
  assert.match(a.explanation, /중앙값 10,000원/);
});

test('처음 보는 가맹점: 200,000원부터 잡는다', () => {
  assert.deepEqual(kinds([tx('2026-03-01', 200000, '테스트새가게')], { kinds: ['new_merchant_large'] }), ['new_merchant_large']);
  assert.deepEqual(kinds([tx('2026-03-01', 199999, '테스트새가게2')], { kinds: ['new_merchant_large'] }), []);
});

test('가격 변경: 같은 금액 3회 뒤 바뀌면 잡고, 2회 뒤면 안 잡는다', () => {
  const three = [tx('2026-01-05', 9900, '테스트구독'), tx('2026-02-05', 9900, '테스트구독'), tx('2026-03-05', 9900, '테스트구독')];
  const [a] = detectAnomalies([...three, tx('2026-04-05', 11900, '테스트구독')], { kinds: ['price_change'] });
  assert.equal(a.kind, 'price_change');
  assert.deepEqual([a.evidence.before, a.evidence.after], [9900, 11900]);
  const two = [tx('2026-01-05', 9900, '테스트구독2'), tx('2026-02-05', 9900, '테스트구독2')];
  assert.deepEqual(kinds([...two, tx('2026-03-05', 11900, '테스트구독2')], { kinds: ['price_change'] }), []);
});

test('같은 날 중복: 같은 날·금액·가맹점 2건이면 한 묶음으로 낸다', () => {
  const a = tx('2026-05-01', 4500, '테스트카페');
  const b = tx('2026-05-01', 4500, '테스트카페');
  const c = tx('2026-05-01', 4600, '테스트카페');
  const found = detectAnomalies([a, b, c], { kinds: ['same_day_duplicate'] });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0].transactionIds, [a.id, b.id]);
  assert.equal(found[0].key, `tx:${a.id},${b.id}`);
});

test('파생 거래·0원 이하·가맹점 없는 거래는 보지 않는다', () => {
  const rows = [
    tx('2026-06-01', 500000, '테스트할부', { origin: 'installment' }),
    tx('2026-06-01', -500000, '테스트환불'),
    tx('2026-06-01', 500000, ''),
  ];
  assert.deepEqual(detectAnomalies(rows), []);
});

test('from/to 밖의 거래는 결과에 없지만 비교 이력으로는 쓴다', () => {
  const base = history(4, [10000, 10000, 10000, 10000]);
  const spike = tx('2026-02-01', 50000);
  assert.deepEqual(kinds([...base, spike], { from: '2026-02-01', kinds: ['amount_spike'] }), ['amount_spike']);
  assert.deepEqual(kinds([...base, spike], { to: '2026-01-31', kinds: ['amount_spike'] }), []);
});

test('급증으로 잡힌 결제는 가격 변경으로 또 내지 않는다', () => {
  const base = [1, 2, 3, 4].map((d) => tx(`2026-06-0${d}`, 9000, '테스트국밥'));
  assert.deepEqual(kinds([...base, tx('2026-06-10', 45000, '테스트국밥')]), ['amount_spike']);
  // 급증을 묻지 않으면 가격 변경으로는 보인다.
  assert.deepEqual(kinds([...base, tx('2026-06-11', 45000, '테스트국밥')], { kinds: ['price_change'] }), ['price_change']);
});
