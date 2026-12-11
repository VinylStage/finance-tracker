'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const XLSX = require('xlsx');
const Database = require('better-sqlite3');
const { startTestServer } = require('./helpers/testServer');
const { detectCardCompany } = require('../src/services/cardExcelImport');

// 신한 이용내역 엑셀이 카드 임포트 라우트로 들어오는가(#813).
// 형식은 공통 엔진 프로파일 shinhan.export.v1 이 정한다. 합성 픽스처만 쓴다 —
// 실데이터는 공개 레포에 넣지 않는다.

const PORT = 21813;
const BASE = `http://127.0.0.1:${PORT}`;
let server;
let dbPath;

before(async () => {
  server = await startTestServer({ port: PORT });
  dbPath = server.dbPath;
});

after(() => {
  if (server) server.stop();
});

const HEADER = ['거래일', '카드구분', '이용카드', '가맹점명', '업종', '승인번호', '금액', '매입구분', '이용구분', '거래통화'];

function shinhanXlsx(dataRows) {
  const ws = XLSX.utils.aoa_to_sheet([HEADER, ...dataRows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '카드이용내역');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function upload(route, buf, filename = '신한카드_이용내역.xlsx') {
  const form = new FormData();
  form.append('files', new Blob([buf]), filename);
  return fetch(`${BASE}${route}`, { method: 'POST', body: form });
}

function rowOf(merchant) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(
      'SELECT date, merchant, amount, payment_style, approval_number FROM transactions WHERE merchant = ?'
    ).get(merchant);
  } finally {
    db.close();
  }
}

const ROWS = [
  ['2026.11.08 05:00', '신용', '본인000*', '신한상점가', '', '43780001', 5000, '결제확정', '일시불', ''],
  ['2026.11.20 12:00', '신용', '본인000*', '신한상점나', '', '00120002', 120000, '결제확정', '할부', ''],
  ['2026.11.10 09:00', '신용', '본인000*', '신한상점다', '', '99880003', 7000, '매입취소', '일시불', ''],
];

test('파일 이름에 신한이 있으면 신한카드로 판별한다', () => {
  assert.strictEqual(detectCardCompany('신한카드_이용내역.xlsx'), 'shinhan');
});

test('미리보기는 취소를 뺀 건수를 신한카드 라벨로 센다', async () => {
  const resp = await upload('/api/card-import?preview=true', shinhanXlsx(ROWS));
  assert.strictEqual(resp.status, 200);
  const body = await resp.json();
  const r = body.results[0];
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.cardCompanyLabel, '신한카드');
  assert.strictEqual(r.count, 2);
  assert.strictEqual(r.skipped, 0);
  assert.strictEqual(rowOf('신한상점가'), undefined, '미리보기는 저장하지 않는다');
});

test('저장하면 승인번호와 할부 구분이 남고 취소 행은 빠진다', async () => {
  const resp = await upload('/api/card-import', shinhanXlsx(ROWS));
  assert.strictEqual(resp.status, 200);
  const body = await resp.json();
  assert.strictEqual(body.results[0].imported, 2);

  const a = rowOf('신한상점가');
  assert.deepStrictEqual(
    { date: a.date, amount: a.amount, payment_style: a.payment_style, approval_number: a.approval_number },
    { date: '2026-11-08', amount: 5000, payment_style: '일시불', approval_number: '43780001' }
  );
  const b = rowOf('신한상점나');
  assert.strictEqual(b.payment_style, '할부');
  assert.strictEqual(b.approval_number, '00120002', '승인번호 앞자리 0 보존');
  assert.strictEqual(rowOf('신한상점다'), undefined, '매입취소는 저장하지 않는다');
});

test('같은 파일을 다시 넣으면 승인번호로 전부 건너뛴다', async () => {
  const resp = await upload('/api/card-import', shinhanXlsx(ROWS));
  const body = await resp.json();
  assert.strictEqual(body.results[0].imported, 0);
  assert.strictEqual(body.results[0].skipped, 2);
});
