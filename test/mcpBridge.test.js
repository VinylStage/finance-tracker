'use strict';
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { startTestServer } = require('./helpers/testServer');
const { buildServer, readConfig } = require('../mcp/server');
const { createClient, resolveBaseUrl, AppDownError } = require('../mcp/client');
const { TOOLS, listTools } = require('../mcp/tools');

// MCP 브리지(ADR 0011, #739). 인수 기준을 테스트로 잠근다.

const PORT = 21978;
const BASE = `http://127.0.0.1:${PORT}`;
const MCP_DIR = path.join(__dirname, '..', 'mcp');

async function connect(serverOpts) {
  const server = buildServer(serverOpts);
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: () => client.close() };
}

// 응답 안 어디에든 그 키가 있는지 본다.
function hasKeyDeep(value, key) {
  if (Array.isArray(value)) return value.some((v) => hasKeyDeep(v, key));
  if (value && typeof value === 'object') {
    return Object.keys(value).some((k) => k === key || hasKeyDeep(value[k], key));
  }
  return false;
}

describe('A. 브리지는 DB 를 열지 않는다', () => {
  test('A-1. mcp/ 코드에 better-sqlite3·src/db import 가 없다', () => {
    for (const f of fs.readdirSync(MCP_DIR).filter((n) => n.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(MCP_DIR, f), 'utf8');
      assert.doesNotMatch(src, /require\(['"]better-sqlite3['"]\)/, `${f} 가 better-sqlite3 를 연다`);
      assert.doesNotMatch(src, /require\(['"][./]*src\/db/, `${f} 가 src/db 를 연다`);
    }
  });

  test('A-2. 루프백이 아닌 주소는 거부한다', () => {
    assert.equal(resolveBaseUrl(BASE), BASE);
    assert.equal(resolveBaseUrl(`http://localhost:${PORT}`), `http://localhost:${PORT}`);
    assert.throws(() => resolveBaseUrl(`http://192.168.0.10:${PORT}`), /이 기기/);
    assert.throws(() => resolveBaseUrl(`https://127.0.0.1:${PORT}`), /http/);
    assert.throws(() => resolveBaseUrl('not a url'), /형식/);
  });

  test('A-3. 앱이 꺼져 있으면 켜는 법을 알려 주는 에러를 낸다', async () => {
    const down = createClient({
      baseUrl: 'http://127.0.0.1:1',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    await assert.rejects(() => down.get('/api/health'), (e) => e instanceof AppDownError && /npm start/.test(e.message));
  });

  test('A-4. 앱이 꺼져 있으면 툴 호출이 isError 로 돌아온다(브리지는 죽지 않는다)', async () => {
    const down = createClient({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    const { client, close } = await connect({ config: readConfig({}), client: down });
    try {
      const res = await client.callTool({ name: 'ft_status', arguments: {} });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /npm start/);
    } finally {
      await close();
    }
  });
});

describe('B. 쓰기 게이트', () => {
  const fake = [
    { name: 'r', write: false },
    { name: 'w', write: true },
  ];

  test('B-1. 플래그가 꺼져 있으면 쓰기 툴은 목록에 없다', () => {
    assert.deepEqual(listTools({ writeEnabled: false }, fake).map((t) => t.name), ['r']);
  });

  test('B-2. FT_MCP_WRITE=1 일 때만 쓰기 툴이 오른다', () => {
    assert.equal(readConfig({}).writeEnabled, false);
    assert.equal(readConfig({ FT_MCP_WRITE: 'true' }).writeEnabled, false);
    assert.equal(readConfig({ FT_MCP_WRITE: '1' }).writeEnabled, true);
    assert.deepEqual(listTools({ writeEnabled: true }, fake).map((t) => t.name), ['r', 'w']);
  });

  test('B-3. tools/list 에 숨긴 툴은 호출도 안 된다', async () => {
    const tools = [
      { ...TOOLS[0] },
      {
        name: 'ft_fake_write', description: 'x', write: true,
        inputSchema: { type: 'object', properties: {} }, annotations: {},
        handler: async () => ({ wrote: true }),
      },
    ];
    const noop = createClient({ fetchImpl: async () => { throw new Error('down'); } });
    const { client, close } = await connect({ config: { writeEnabled: false }, client: noop, tools });
    try {
      const list = await client.listTools();
      assert.ok(!list.tools.some((t) => t.name === 'ft_fake_write'));
      const res = await client.callTool({ name: 'ft_fake_write', arguments: {} });
      assert.equal(res.isError, true);
    } finally {
      await close();
    }
  });

  test('B-4. 모든 툴이 annotation 을 갖고, 지금 툴은 전부 읽기 전용이다', () => {
    for (const t of TOOLS) {
      assert.equal(typeof t.annotations.readOnlyHint, 'boolean', t.name);
      assert.equal(typeof t.annotations.destructiveHint, 'boolean', t.name);
      assert.equal(typeof t.annotations.idempotentHint, 'boolean', t.name);
      assert.equal(t.write, false, t.name);
    }
  });
});

describe('C. 실제 앱과 붙여서', () => {
  let server;
  let mcp;

  async function api(method, url, body, headers = {}) {
    const res = await fetch(`${BASE}${url}`, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  before(async () => {
    server = await startTestServer({ port: PORT });
    try {
      const pms = await api('GET', '/api/payment-methods');
      const pm = pms.body[0].id;
      const cats = await api('GET', '/api/categories');
      const created = await api('POST', '/api/transactions', {
        date: '2026-08-04', amount: 12345, merchant: 'MCP 테스트', approval_number: '12345678',
        category_id: cats.body[0].id, payment_method_id: pm,
      });
      assert.equal(created.status, 201, created.text);
      const product = await api('POST', '/api/card-products', {
        payment_method_id: pm, issuer: '테스트카드', product_name: '테스트 상품', card_type: '신용',
      });
      assert.ok([200, 201].includes(product.status), product.text);
      mcp = await connect({ config: { baseUrl: BASE, writeEnabled: false } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('C-1. 읽기 툴 9개가 목록에 있다', async () => {
    const list = await mcp.client.listTools();
    assert.deepEqual(
      list.tools.map((t) => t.name).sort(),
      [
        'ft_debt_interest_projection', 'ft_debts', 'ft_installment_billing_estimate', 'ft_installments',
        'ft_list_categories', 'ft_list_payment_methods', 'ft_revolving', 'ft_savings', 'ft_status',
      ],
    );
  });

  test('C-2. ft_status 가 서버 상태와 데이터 연도를 낸다', async () => {
    const res = await mcp.client.callTool({ name: 'ft_status', arguments: {} });
    assert.ok(!res.isError, res.content[0].text);
    const s = res.structuredContent;
    assert.equal(s.serverUp, true);
    assert.equal(s.writeEnabled, false);
    assert.equal(s.dataYears.to, '2026');
    assert.match(s.today, /^\d{4}-\d{2}-\d{2}$/);
  });

  test('C-3. 카테고리 금액은 정수와 문자열을 같이 낸다', async () => {
    const res = await mcp.client.callTool({ name: 'ft_list_categories', arguments: {} });
    const c = res.structuredContent.categories[0];
    assert.equal(typeof c.monthlyBudget.value, 'number');
    assert.match(c.monthlyBudget.formatted, /원$/);
    assert.ok('majorType' in c);
  });

  test('C-4. 결제수단에 카드 상품이 붙어 나온다', async () => {
    const res = await mcp.client.callTool({ name: 'ft_list_payment_methods', arguments: {} });
    const all = res.structuredContent.paymentMethods.flatMap((m) => m.cardProducts);
    assert.ok(all.some((p) => p.productName === '테스트 상품' && p.issuer === '테스트카드'));
  });

  test('C-5. 어떤 툴 응답에도 approval_number 가 없다', async () => {
    // 필수 인자가 있는 툴은 D 묶음이 따로 검사한다. 여기서는 인자 없이 부를 수 있는 툴만 본다.
    for (const t of TOOLS.filter((x) => !(x.inputSchema.required || []).length)) {
      const res = await mcp.client.callTool({ name: t.name, arguments: {} });
      assert.ok(!res.isError, `${t.name}: ${res.content[0].text}`);
      assert.equal(hasKeyDeep(res.structuredContent, 'approval_number'), false, t.name);
      assert.doesNotMatch(res.content[0].text, /approval_number|12345678/, t.name);
    }
  });

  test('C-6. X-FT-Actor: mcp 로 쓴 것은 감사 로그에 mcp 로 남고 화면에서 되돌릴 수 있다', async () => {
    const cats = await api('GET', '/api/categories');
    const pms = await api('GET', '/api/payment-methods');
    const created = await api('POST', '/api/transactions', {
      date: '2026-08-05', amount: 777, merchant: 'MCP 가 쓴 거래',
      category_id: cats.body[0].id, payment_method_id: pms.body[0].id,
    }, { 'X-FT-Actor': 'mcp' });
    assert.equal(created.status, 201, created.text);

    const log = await api('GET', '/api/audit/log?actor=mcp');
    assert.equal(log.status, 200, log.text);
    const rows = log.body.data;
    assert.ok(rows.some((r) => r.actor === 'mcp' && r.table_name === 'transactions'), JSON.stringify(log.body).slice(0, 300));

    const undo = await api('POST', '/api/audit/undo', {});
    assert.equal(undo.status, 200, undo.text);
    const after = await api('GET', `/api/transactions/${created.body.id}`);
    assert.equal(after.status, 404);
  });

  test('C-7. mcp 가 아닌 X-FT-Actor 값은 무시하고 user 로 남는다', async () => {
    const cats = await api('GET', '/api/categories');
    const pms = await api('GET', '/api/payment-methods');
    const created = await api('POST', '/api/transactions', {
      date: '2026-08-06', amount: 888, merchant: '헤더 위조',
      category_id: cats.body[0].id, payment_method_id: pms.body[0].id,
    }, { 'X-FT-Actor': 'system' });
    assert.equal(created.status, 201, created.text);
    // 행 id 는 C-6 이 되돌린 뒤 재사용될 수 있다. 그래서 id 가 아니라 이 INSERT 의 내용으로 찾는다.
    const log = await api('GET', '/api/audit/log?actor=all');
    const insert = log.body.data.find((r) => r.op === 'INSERT' && r.table_name === 'transactions'
      && String(r.after_json).includes('헤더 위조'));
    assert.ok(insert, '감사 로그에 INSERT 가 없다');
    assert.equal(insert.actor, 'user');
  });
});

describe('D. 할부·리볼빙·부채·저축 조회 툴(#743)', () => {
  const D_PORT = PORT + 1;
  const D_BASE = `http://127.0.0.1:${D_PORT}`;
  let server;
  let mcp;
  let pm;
  let creditLineId;
  let generalId;

  async function api(method, url, body) {
    const res = await fetch(`${D_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(name, args = {}) {
    const res = await mcp.client.callTool({ name, arguments: args });
    return res;
  }

  async function auditTotal() {
    const log = await api('GET', '/api/audit/log?actor=all&limit=1');
    assert.equal(log.status, 200, log.text);
    return log.body.total;
  }

  before(async () => {
    server = await startTestServer({ port: D_PORT });
    try {
      pm = (await api('GET', '/api/payment-methods')).body[0].id;
      const inst = await api('POST', '/api/installments', {
        purchase_date: '2026-10-03', merchant: '할부 가맹점', total_amount: 300000, months: 3,
        monthly_amount: 100000, payment_method_id: pm, start_billing_month: '2026-11',
      });
      assert.equal(inst.status, 201, inst.text);
      const line = await api('POST', '/api/debts', {
        name: '테스트 마통', balance: 1000000, annual_rate: 6, type: '마이너스통장', memo: '계좌 000-0000',
        loan_type: 'credit_line', credit_limit: 3000000, interest_day: 10, rate_effective_from: '2026-01-01',
      });
      assert.equal(line.status, 201, line.text);
      creditLineId = line.body.id;
      const general = await api('POST', '/api/debts', { name: '테스트 일반대출', balance: 5000000, annual_rate: 3 });
      assert.equal(general.status, 201, general.text);
      generalId = general.body.id;
      const sav = await api('POST', '/api/savings', {
        name: '테스트 적금', monthly_contribution: 100000, start_date: '2026-07-27',
        maturity_date: '2029-07-27', expected_payout: 3900000,
      });
      assert.ok([200, 201].includes(sav.status), sav.text);
      const rev = await api('POST', '/api/revolving', {
        month: '2026-11', payment_method_id: pm, carried_balance: 200000, new_charge: 50000, paid_amount: 100000, interest: 3000,
      });
      assert.equal(rev.status, 201, rev.text);
      mcp = await connect({ config: { baseUrl: D_BASE, writeEnabled: false } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('D-1. 할부 목록: 남은 회차·금액 형식·이번 달 합계', async () => {
    const res = await call('ft_installments');
    assert.ok(!res.isError, res.content[0].text);
    const i = res.structuredContent.installments.find((x) => x.merchant === '할부 가맹점');
    assert.ok(i);
    assert.equal(i.months, 3);
    assert.equal(i.totalAmount.value, 300000);
    assert.equal(i.monthlyAmount.formatted, '100,000원');
    assert.equal(typeof i.remainingMonths, 'number');
    assert.ok(i.basis && typeof i.basis.reason === 'string');
    assert.equal(typeof res.structuredContent.thisMonthTotal.value, 'number');
  });

  test('D-2. 할부 목록 조회는 감사 로그를 늘리지 않는다(자동 완료 스윕 없음)', async () => {
    const before = await auditTotal();
    await call('ft_installments');
    await call('ft_installments', { status: '완료' });
    assert.equal(await auditTotal(), before);
  });

  test('D-3. 청구 미리보기는 쓰기 플래그 없이 돌고 DB 를 바꾸지 않는다', async () => {
    const auditBefore = await auditTotal();
    const instBefore = (await api('GET', '/api/installments')).body.data.length;
    const res = await call('ft_installment_billing_estimate', {
      totalAmount: 1200000, months: 12, startBillingMonth: '2027-01', paymentMethodId: pm,
    });
    assert.ok(!res.isError, res.content[0].text);
    const e = res.structuredContent;
    assert.equal(e.rows.length, 12);
    assert.equal(e.totals.principal.value, 1200000);
    assert.equal(e.rows[0].billingMonth, '2027-01');
    assert.ok(e.basis && e.basis.reason);
    assert.equal(await auditTotal(), auditBefore);
    assert.equal((await api('GET', '/api/installments')).body.data.length, instBefore);
  });

  test('D-4. 청구 미리보기 필수값이 빠지면 isError', async () => {
    const res = await call('ft_installment_billing_estimate', { totalAmount: 1000, months: 2 });
    assert.equal(res.isError, true);
  });

  test('D-5. 부채 목록: 한도 여유를 내고 메모는 내보내지 않는다', async () => {
    const res = await call('ft_debts');
    assert.ok(!res.isError, res.content[0].text);
    const s = res.structuredContent;
    assert.equal(hasKeyDeep(s, 'memo'), false);
    assert.doesNotMatch(res.content[0].text, /000-0000/);
    const line = s.debts.find((d) => d.id === creditLineId);
    assert.equal(line.loanType, 'credit_line');
    assert.equal(line.creditLine.available.value, 2000000);
    assert.equal(line.creditLine.overLimit, false);
    assert.equal(s.debts.find((d) => d.id === generalId).creditLine, null);
    assert.equal(s.totalBalance.value, 6000000);
  });

  test('D-6. 마통 이자 예측: 결제일별 이자와 가정을 낸다', async () => {
    const res = await call('ft_debt_interest_projection', { debtId: creditLineId, from: '2026-12-01', to: '2027-02-01' });
    assert.ok(!res.isError, res.content[0].text);
    const p = res.structuredContent;
    assert.ok(p.totalInterest.value > 0);
    assert.deepEqual(p.postings.map((x) => x.date), ['2026-12-10', '2027-01-10']);
    assert.ok(p.assumptions.length >= 1);
    assert.match(p.assumptions.join(' '), /금리/);
  });

  test('D-7. 일반 대출 이자 예측은 지원하지 않는다고 isError 로 답한다', async () => {
    const res = await call('ft_debt_interest_projection', { debtId: generalId, from: '2026-12-01', to: '2027-02-01' });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /마이너스통장/);
  });

  test('D-8. 적금 목록', async () => {
    const res = await call('ft_savings');
    assert.ok(!res.isError, res.content[0].text);
    const sv = res.structuredContent.savings.find((x) => x.name === '테스트 적금');
    assert.equal(sv.monthlyContribution.value, 100000);
    assert.equal(sv.maturityDate, '2029-07-27');
    assert.equal(sv.expectedPayout.value, 3900000);
  });

  test('D-9. 리볼빙 이력과 현재 이월 잔액', async () => {
    const res = await call('ft_revolving', { paymentMethodId: pm });
    assert.ok(!res.isError, res.content[0].text);
    const r = res.structuredContent;
    assert.equal(r.history.length, 1);
    assert.equal(r.history[0].nextCarriedBalance.value, 153000);
    assert.equal(r.currentCarriedBalance.value, 153000);
    assert.match(r.assumption, /가정/);
  });
});
