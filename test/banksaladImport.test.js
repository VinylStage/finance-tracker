'use strict';
const { test, describe, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');

// 뱅크샐러드 가계부 내역 가져오기(#816). 합성 데이터만 쓴다 — 실데이터는 공개
// 레포에 넣지 않는다. 실사용 DB 를 건드리지 않는다.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-banksalad-'));
process.env.DB_PATH = path.join(dir, 'test.db');

const db = require('../src/db/init');
const {
  parseBanksalad, planImport, applyPlan, resolveMethod, cardKey, toIsoDate, toAmount,
} = require('../src/services/banksaladImport');

after(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const HEADER = ['날짜', '시간', '타입', '대분류', '소분류', '내용', '금액', '화폐', '결제수단', '메모'];

function xlsxOf(rows, { sheet = '가계부 내역', preamble = [] } = {}) {
  const ws = XLSX.utils.aoa_to_sheet([...preamble, HEADER, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '뱅샐현황');
  XLSX.utils.book_append_sheet(wb, ws, sheet);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function exp(date, merchant, amount, method = '가나 테스트카드(가나카드)', extra = {}) {
  return [date, '12:00', extra.type || '지출', extra.major || '식비', extra.minor || '카페', merchant, amount,
    extra.currency || 'KRW', method, extra.memo || ''];
}

let pmGana;
let pmDara;
let categoryId;
beforeEach(() => {
  db.prepare('DELETE FROM transactions').run();
  db.prepare('DELETE FROM installments').run();
  db.prepare("DELETE FROM payment_methods WHERE name IN ('가나카드', '다라카드')").run();
  pmGana = Number(db.prepare("INSERT INTO payment_methods (name, type) VALUES ('가나카드', '신용')").run().lastInsertRowid);
  pmDara = Number(db.prepare("INSERT INTO payment_methods (name, type) VALUES ('다라카드', '신용')").run().lastInsertRowid);
  categoryId = db.prepare('SELECT id FROM categories LIMIT 1').get().id;
});

function addTx(date, amount, pm, origin = 'manual', merchant = 'x') {
  db.prepare(`INSERT INTO transactions (date, category_id, amount, payment_method_id, merchant, origin)
    VALUES (?, ?, ?, ?, ?, ?)`).run(date, categoryId, amount, pm, merchant, origin);
}

function plan(rows, overrides) {
  return planImport(parseBanksalad(xlsxOf(rows)), overrides);
}

function methodSummary(p, name) {
  return p.summary.methods.find((m) => m.paymentMethod === name);
}

describe('셀 해석', () => {
  test('날짜는 문자열·엑셀 serial·Date 를 모두 받는다', () => {
    assert.strictEqual(toIsoDate('2026.11.03'), '2026-11-03');
    assert.strictEqual(toIsoDate('2026-1-5'), '2026-01-05');
    assert.strictEqual(toIsoDate(46329), '2026-11-03');
    assert.strictEqual(toIsoDate(new Date(2026, 10, 3)), '2026-11-03');
    assert.strictEqual(toIsoDate('어제'), null);
  });

  test('금액은 숫자와 쉼표 문자열을 받는다', () => {
    assert.strictEqual(toAmount(-5000), -5000);
    assert.strictEqual(toAmount('-12,300'), -12300);
    assert.strictEqual(toAmount('abc'), null);
  });
});

describe('결제수단 매핑', () => {
  const pms = [
    { id: 1, name: '가나카드' }, { id: 2, name: '체크카드' }, { id: 3, name: '가나다카드' }, { id: 4, name: '라마카드' },
  ];

  test('일반 분류용 이름(신용카드·체크카드)은 키워드가 되지 않는다', () => {
    assert.strictEqual(cardKey('체크카드'), null);
    assert.strictEqual(cardKey('신용카드'), null);
    assert.strictEqual(cardKey('가나카드'), '가나');
  });

  test('키워드가 하나만 맞으면 붙이고, 여럿이면 모호로 둔다', () => {
    assert.strictEqual(resolveMethod('라마 포인트 체크카드', pms).pm.id, 4);
    assert.strictEqual(resolveMethod('가나다 플러스카드', pms).reason, 'ambiguous');
  });

  test('카드가 아닌 결제수단은 붙이지 않는다', () => {
    assert.strictEqual(resolveMethod('가나은행 입출금통장', pms).reason, 'not_card');
  });

  test('덮어쓰기: 이름이면 그 결제수단, null 이면 제외', () => {
    assert.strictEqual(resolveMethod('가나다 플러스카드', pms, { '가나다 플러스카드': '가나다카드' }).pm.id, 3);
    assert.strictEqual(resolveMethod('라마 포인트 체크카드', pms, { '라마 포인트 체크카드': null }).reason, 'excluded');
    assert.strictEqual(resolveMethod('라마 포인트 체크카드', pms, { '라마 포인트 체크카드': '없는카드' }).reason, 'override_not_found');
  });
});

describe('파싱', () => {
  test('지출만 읽고 수입·이체는 개수만 센다. 헤더 앞 행은 건너뛴다', () => {
    const buf = xlsxOf([
      exp('2026-11-03', '상점가', -5000),
      exp('2026-11-03', '월급', 100000, '가나은행 통장', { type: '수입' }),
      exp('2026-11-04', '내계좌', -20000, '가나은행 통장', { type: '이체' }),
      exp('', '날짜없음', -1000),
      exp('2026-11-05', '영원', 0),
    ], { preamble: [['뱅크샐러드 내보내기'], []] });
    const parsed = parseBanksalad(buf);
    assert.strictEqual(parsed.expenses.length, 1);
    assert.strictEqual(parsed.otherTypes, 2);
    assert.strictEqual(parsed.zeroAmount, 1);
    assert.deepStrictEqual(parsed.invalid.map((r) => r.reason), ['날짜']);
  });

  test('「가계부 내역」 시트가 없으면 사용자 입력 오류', () => {
    const ws = XLSX.utils.aoa_to_sheet([HEADER]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    assert.throws(() => parseBanksalad(buf), { name: 'UserInputError' });
  });
});

describe('계획', () => {
  test('결제수단의 마지막 직접 입력일 이전은 건너뛰고, 당일은 개수 기준으로 판정한다', () => {
    addTx('2026-10-10', 5000, pmGana);
    addTx('2026-10-20', 9000, pmGana, 'recurring'); // 반복 규칙 거래는 기준일을 밀지 않는다
    const p = plan([
      exp('2026-10-01', '앞', -1000),
      exp('2026-10-10', '같은날기존', -5000),
      exp('2026-10-10', '같은날새것', -5000),
      exp('2026-10-15', '뒤', -2000),
    ]);
    const s = methodSummary(p, '가나카드');
    assert.strictEqual(s.cutoff, '2026-10-10');
    assert.strictEqual(s.skipped.before_cutoff, 1);
    assert.strictEqual(s.skipped.duplicate, 1);
    assert.strictEqual(s.new, 2);
  });

  test('등록된 할부와 구매일·총액이 맞는 행은 넣지 않는다', () => {
    db.prepare(`INSERT INTO installments (purchase_date, merchant, total_amount, months, monthly_amount, payment_method_id, start_billing_month)
      VALUES ('2026-11-05', '할부상점', 300000, 3, 100000, ?, '2026-12')`).run(pmGana);
    const p = plan([exp('2026-11-05', '할부상점(다른이름)', -300000), exp('2026-11-05', '다른결제', -30000)]);
    const s = methodSummary(p, '가나카드');
    assert.strictEqual(s.skipped.installment, 1);
    assert.strictEqual(s.new, 1);
  });

  test('반복 규칙 거래와 금액이 같고 ±3일이면 이미 있는 것으로 본다(한 건씩만)', () => {
    addTx('2026-11-10', 13900, pmGana, 'recurring');
    const p = plan([
      exp('2026-11-12', '구독', -13900),
      exp('2026-11-12', '구독두번째', -13900),
      exp('2026-11-20', '먼날', -13900),
    ]);
    const s = methodSummary(p, '가나카드');
    assert.strictEqual(s.skipped.recurring, 1);
    assert.strictEqual(s.new, 2);
  });

  test('환불은 앞선 같은 금액 결제와 짝지어 둘 다 빼고, 짝이 없으면 음수로 넣는다', () => {
    const p = plan([
      exp('2026-11-01', '샀다', -8000),
      exp('2026-11-03', '샀다 취소', 8000),
      exp('2026-11-04', '예전 결제의 환불', 4000),
    ]);
    const s = methodSummary(p, '가나카드');
    assert.strictEqual(s.skipped.refund_pair, 2);
    assert.strictEqual(s.new, 1);
    assert.strictEqual(s.refunds, 1);
    assert.strictEqual(p.toInsert[0].amount, -4000);
  });

  test('매핑 안 된 결제수단은 넣지 않고 목록으로 알린다', () => {
    const p = plan([exp('2026-11-01', 'a', -1000, '어딘가 페이머니'), exp('2026-11-02', 'b', -1000, '어딘가 페이머니')]);
    assert.strictEqual(p.toInsert.length, 0);
    assert.deepStrictEqual(p.summary.unmapped, [{ method: '어딘가 페이머니', rows: 2, reason: 'not_card' }]);
  });

  test('분류: 이름이 같은 카테고리가 하나면 붙이고, 덮어쓰기를 먼저 본다. 원래 분류는 메모에 남는다', () => {
    const p = plan([
      exp('2026-11-01', '밥', -9000, undefined, { major: '식비', minor: '한식' }),
      exp('2026-11-02', '책', -15000, undefined, { major: '문화', minor: '도서', memo: '선물' }),
    ], { categories: { '문화/도서': { major_type: '선택지출', name: '교육·자기계발' } } });
    const food = db.prepare("SELECT id FROM categories WHERE name = '식비'").get().id;
    const edu = db.prepare("SELECT id FROM categories WHERE name = '교육·자기계발'").get().id;
    assert.strictEqual(p.toInsert[0].category_id, food);
    assert.strictEqual(p.toInsert[1].category_id, edu);
    assert.strictEqual(p.toInsert[1].memo, '뱅크샐러드: 문화>도서 · 선물');
  });

  test('결제수단별로 따로 판정한다', () => {
    addTx('2026-11-10', 1000, pmGana);
    const p = plan([exp('2026-11-01', 'a', -1000), exp('2026-11-01', 'b', -1000, '다라 카드')]);
    assert.strictEqual(methodSummary(p, '가나카드').skipped.before_cutoff, 1);
    assert.strictEqual(methodSummary(p, '다라카드').new, 1);
    assert.strictEqual(p.toInsert[0].payment_method_id, pmDara);
  });
});

describe('한 결제수단에 모이는 여러 카드', () => {
  test('기존 거래 개수를 카드끼리 나눠 쓴다(같은 거래를 두 번 넣지 않는다)', () => {
    addTx('2026-11-03', 7000, pmGana);
    addTx('2026-11-03', 7000, pmGana);
    const p = plan([
      exp('2026-11-03', '카드1', -7000, '가나 첫째카드'),
      exp('2026-11-03', '카드2', -7000, '가나 둘째카드'),
      exp('2026-11-03', '카드2 또', -7000, '가나 둘째카드'),
    ]);
    const first = p.summary.methods.find((m) => m.method === '가나 첫째카드');
    const second = p.summary.methods.find((m) => m.method === '가나 둘째카드');
    assert.strictEqual(first.skipped.duplicate + second.skipped.duplicate, 2);
    assert.strictEqual(p.summary.totals.new, 1);
  });

  test('할부 한 건은 한 카드에서만 소진된다', () => {
    db.prepare(`INSERT INTO installments (purchase_date, merchant, total_amount, months, monthly_amount, payment_method_id, start_billing_month)
      VALUES ('2026-11-05', '할부', 90000, 3, 30000, ?, '2026-12')`).run(pmGana);
    const p = plan([exp('2026-11-05', 'a', -90000, '가나 첫째카드'), exp('2026-11-05', 'b', -90000, '가나 둘째카드')]);
    assert.strictEqual(p.summary.totals.new, 1);
  });
});

describe('실행', () => {
  test('계획대로 넣고, 다시 계획하면 전부 건너뛴다', () => {
    const rows = [exp('2026-11-01', '상점', -5000), exp('2026-11-01', '상점', -5000), exp('2026-11-02', '기타', -700, undefined, { major: '없는분류', minor: '' })];
    const p1 = plan(rows);
    assert.strictEqual(applyPlan(p1), 3);
    const saved = db.prepare('SELECT amount, payment_style, origin FROM transactions WHERE payment_method_id = ? ORDER BY id').all(pmGana);
    assert.deepStrictEqual(saved.map((r) => r.amount), [5000, 5000, 700]);
    assert.ok(saved.every((r) => r.payment_style === '일시불' && r.origin === 'manual'));
    const uncategorized = db.prepare(`SELECT COUNT(*) AS c FROM transactions t JOIN categories c ON c.id = t.category_id
      WHERE c.major_type = '미분류'`).get().c;
    assert.strictEqual(uncategorized, 1);

    const p2 = plan(rows);
    assert.strictEqual(p2.summary.totals.new, 0);
  });
});
