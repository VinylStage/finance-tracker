'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const XLSX = require('xlsx');
const Database = require('better-sqlite3');
const { startTestServer } = require('./helpers/testServer');

// 뱅크샐러드 가져오기 라우트(#816): 미리보기는 DB 를 바꾸지 않고, 실행 건수가
// 미리보기와 같고, 다시 넣으면 전부 건너뛴다. 합성 데이터만 쓴다.

const PORT = 21816;
const BASE = `http://127.0.0.1:${PORT}`;
let server;

before(async () => {
  server = await startTestServer({ port: PORT });
  const db = new Database(server.dbPath);
  try {
    db.prepare("INSERT INTO payment_methods (name, type) VALUES ('가나카드', '신용')").run();
  } finally {
    db.close();
  }
});

after(() => {
  if (server) server.stop();
});

const HEADER = ['날짜', '시간', '타입', '대분류', '소분류', '내용', '금액', '화폐', '결제수단', '메모'];

function xlsxOf(rows) {
  const ws = XLSX.utils.aoa_to_sheet([HEADER, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '가계부 내역');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function post(buf, { preview = false, filename = 'banksalad.xlsx' } = {}) {
  const form = new FormData();
  form.append('file', new Blob([buf]), filename);
  return fetch(`${BASE}/api/banksalad-import${preview ? '?preview=true' : ''}`, { method: 'POST', body: form });
}

function txCount() {
  const db = new Database(server.dbPath, { readonly: true });
  try {
    return db.prepare('SELECT COUNT(*) AS c FROM transactions').get().c;
  } finally {
    db.close();
  }
}

const FILE = xlsxOf([
  ['2026-11-01', '09:00', '지출', '식비', '카페', '합성카페', -4500, 'KRW', '가나 합성카드', ''],
  ['2026-11-02', '10:00', '지출', '쇼핑', '온라인', '합성몰', -30000, 'KRW', '가나 합성카드', ''],
  ['2026-11-03', '10:00', '지출', '쇼핑', '온라인', '합성몰 환불', 30000, 'KRW', '가나 합성카드', ''],
  ['2026-11-04', '11:00', '지출', '생활', '마트', '합성마트', -12000, 'KRW', '합성 페이머니', ''],
  ['2026-11-05', '12:00', '이체', '이체', '내계좌', '합성이체', -50000, 'KRW', '합성은행 통장', ''],
]);

test('미리보기는 DB 를 바꾸지 않고 결제수단별 건수를 돌려준다', async () => {
  const before = txCount();
  const res = await post(FILE, { preview: true });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.preview, true);
  assert.strictEqual(body.expenseRows, 4);
  assert.strictEqual(body.otherTypeRows, 1);
  assert.strictEqual(body.totals.new, 1);
  const gana = body.methods.find((m) => m.paymentMethod === '가나카드');
  assert.strictEqual(gana.skipped.refund_pair, 2);
  assert.deepStrictEqual(body.unmapped.map((u) => u.method), ['합성 페이머니']);
  assert.strictEqual(txCount(), before);
});

test('실행 건수가 미리보기와 같고, 다시 넣으면 전부 건너뛴다', async () => {
  const before = txCount();
  const first = await (await post(FILE)).json();
  assert.strictEqual(first.imported, 1);
  assert.strictEqual(txCount(), before + 1);
  const again = await (await post(FILE)).json();
  assert.strictEqual(again.imported, 0);
  assert.strictEqual(txCount(), before + 1);
});

test('엑셀이 아니거나 형식이 다르면 400', async () => {
  const wrongExt = await post(Buffer.from('a,b'), { filename: 'x.csv' });
  assert.strictEqual(wrongExt.status, 400);
  const ws = XLSX.utils.aoa_to_sheet([['아무', '열']]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '가계부 내역');
  const res = await post(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  assert.strictEqual(res.status, 400);
  const noFile = await fetch(`${BASE}/api/banksalad-import`, { method: 'POST', body: new FormData() });
  assert.strictEqual(noFile.status, 400);
});
