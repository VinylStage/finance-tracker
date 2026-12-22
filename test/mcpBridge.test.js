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

  test('B-4. 모든 툴이 annotation 을 갖고, 쓰기 툴은 정해진 목록뿐이다', () => {
    for (const t of TOOLS) {
      assert.equal(typeof t.annotations.readOnlyHint, 'boolean', t.name);
      assert.equal(typeof t.annotations.destructiveHint, 'boolean', t.name);
      assert.equal(typeof t.annotations.idempotentHint, 'boolean', t.name);
      // 읽기 전용 표시와 쓰기 게이트가 어긋나면 안 된다.
      assert.equal(t.annotations.readOnlyHint, !t.write, t.name);
    }
    assert.deepEqual(TOOLS.filter((t) => t.write).map((t) => t.name).sort(), [
      'ft_accept_recurring_suggestion', 'ft_categorize_apply', 'ft_create_transaction', 'ft_delete_transaction',
      'ft_dismiss_anomaly', 'ft_dismiss_recurring_suggestion', 'ft_import_draft_commit', 'ft_set_category_budget',
      'ft_toggle_threshold_exclusion', 'ft_undo', 'ft_update_transaction',
    ]);
    // 지우는 툴은 destructiveHint 로 표시한다.
    for (const name of ['ft_delete_transaction', 'ft_undo']) {
      assert.equal(TOOLS.find((t) => t.name === name).annotations.destructiveHint, true, name);
    }
  });

  test('B-5. 전체 삭제·덮어쓰기 임포트로 가는 길이 툴에 없다', () => {
    const src = fs.readFileSync(path.join(MCP_DIR, 'tools.js'), 'utf8');
    // 거래 삭제는 id 가 붙은 경로뿐이다. 데이터 임포트·전체 삭제 라우트는 부르지 않는다.
    assert.doesNotMatch(src, /del\((['"`])\/api\/transactions\1\)/);
    assert.doesNotMatch(src, /\/api\/data\//);
    assert.doesNotMatch(src, /import\?mode=overwrite|overwrite/);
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

  test('C-1. 읽기 툴 36개만 목록에 있다(쓰기 툴은 숨김)', async () => {
    const list = await mcp.client.listTools();
    assert.deepEqual(
      list.tools.map((t) => t.name).sort(),
      [
        'ft_budget_status', 'ft_budget_vs_actual', 'ft_card_benefits', 'ft_card_billing', 'ft_card_missed_benefit',
        'ft_card_threshold_transactions', 'ft_card_thresholds', 'ft_cashflow', 'ft_categorize_preview', 'ft_category_breakdown',
        'ft_compare_periods', 'ft_debt_interest_projection', 'ft_debts', 'ft_estimate_card_benefit',
        'ft_import_draft_preview', 'ft_installment_billing_estimate', 'ft_installments',
        'ft_list_anomalies', 'ft_list_categories', 'ft_list_payment_methods', 'ft_list_uncategorized', 'ft_list_undoable', 'ft_monthly_totals', 'ft_recommend_card',
        'ft_recurring_due', 'ft_recurring_rules', 'ft_recurring_suggestions',
        'ft_resolve_category', 'ft_resolve_merchant', 'ft_resolve_period', 'ft_revolving', 'ft_savings',
        'ft_search_transactions', 'ft_spending_query', 'ft_status', 'ft_top_merchants',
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

describe('E. 거래·집계 조회 툴(#740)', () => {
  const E_PORT = PORT + 2;
  const E_BASE = `http://127.0.0.1:${E_PORT}`;
  const THIS_MONTH = new Date().toLocaleDateString('sv-SE').slice(0, 7);
  const TODAY = new Date().toLocaleDateString('sv-SE');
  let server;
  let mcp;
  let food;
  let salary;
  let pm;

  async function api(method, url, body) {
    const res = await fetch(`${E_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(name, args = {}) {
    const res = await mcp.client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res;
  }

  before(async () => {
    server = await startTestServer({ port: E_PORT });
    try {
      pm = (await api('GET', '/api/payment-methods')).body[0].id;
      const cat = await api('POST', '/api/categories', { major_type: '변동필수', name: '테스트 식비', monthly_budget: 300000 });
      assert.ok([200, 201].includes(cat.status), cat.text);
      food = cat.body.id;
      salary = (await api('GET', '/api/categories')).body.find((c) => c.major_type === '수입').id;
      const rows = [
        { date: `${THIS_MONTH}-01`, amount: 12000, merchant: '가게A', category_id: food, memo: '비밀 메모', approval_number: '87654321' },
        { date: `${THIS_MONTH}-01`, amount: 8000, merchant: '가게A', category_id: food },
        { date: `${THIS_MONTH}-01`, amount: 30000, merchant: '가게B', category_id: food },
        { date: `${THIS_MONTH}-01`, amount: 1000000, merchant: '회사', category_id: salary },
        { date: '2025-03-10', amount: 5000, merchant: '가게C', category_id: food },
      ];
      for (const r of rows) {
        const created = await api('POST', '/api/transactions', { ...r, payment_method_id: pm });
        assert.equal(created.status, 201, created.text);
      }
      mcp = await connect({ config: { baseUrl: E_BASE, writeEnabled: false } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('E-1. 검색: limit 을 넘으면 truncated, 메모·승인번호는 없다', async () => {
    const res = await call('ft_search_transactions', { merchant: '가게', limit: 2 });
    const s = res.structuredContent;
    assert.equal(s.total, 4);
    assert.equal(s.items.length, 2);
    assert.equal(s.truncated, true);
    assert.equal(hasKeyDeep(s, 'memo'), false);
    assert.equal(hasKeyDeep(s, 'approval_number'), false);
    assert.doesNotMatch(res.content[0].text, /비밀 메모|87654321/);
    const last = await call('ft_search_transactions', { merchant: '가게', limit: 2, offset: 2 });
    assert.equal(last.structuredContent.truncated, false);
  });

  test('E-2. 검색 limit 은 100 으로 자른다', async () => {
    let seen;
    const spy = createClient({
      baseUrl: E_BASE,
      fetchImpl: async (url) => { seen = url; return new Response(JSON.stringify({ data: [], total: 0 })); },
    });
    const tool = TOOLS.find((t) => t.name === 'ft_search_transactions');
    await tool.handler(spy, { limit: 500 });
    assert.match(seen, /limit=100(&|$)/);
  });

  test('E-3. 월별 합계가 화면 API 와 같다', async () => {
    const year = Number(THIS_MONTH.slice(0, 4));
    const res = await call('ft_monthly_totals', { year });
    const screen = (await api('GET', `/api/transactions/summary/by-month?year=${year}`)).body.data;
    const m = res.structuredContent.months.find((x) => x.month === THIS_MONTH);
    const sm = screen.find((x) => x.month === THIS_MONTH);
    assert.equal(m.expense.value, sm.expense);
    assert.equal(m.income.value, sm.income);
    assert.equal(m.expense.value, 50000);
    assert.equal(m.income.value, 1000000);
    assert.match(res.structuredContent.basis, /할부/);
  });

  test('E-4. 카테고리별 지출: 합계와 비중', async () => {
    const res = await call('ft_category_breakdown', { from: `${THIS_MONTH}-01`, to: TODAY });
    const s = res.structuredContent;
    assert.equal(s.total.value, 50000);
    const f = s.categories.find((c) => c.category === '테스트 식비');
    assert.equal(f.total.value, 50000);
    assert.equal(f.share, 1);
  });

  test('E-5. 이번 달 예산 대비는 대시보드 budgets 와 같고, 지난달도 조회된다', async () => {
    const res = await call('ft_budget_vs_actual', {});
    const dash = (await api('GET', '/api/transactions/summary/dashboard')).body.budgets;
    const t = res.structuredContent.categories.find((c) => c.category === '테스트 식비');
    const d = dash.find((b) => b.name === '테스트 식비');
    assert.equal(res.structuredContent.month, THIS_MONTH);
    assert.equal(t.spent.value, d.spent);
    assert.equal(t.budget.value, 300000);
    assert.equal(t.ratio, round2(50000 / 300000));
    const past = await call('ft_budget_vs_actual', { month: '2025-03' });
    assert.equal(past.structuredContent.categories.find((c) => c.category === '테스트 식비').spent.value, 5000);
  });

  test('E-6. 상위 가맹점: 이번 달은 대시보드와 같고 건수를 낸다', async () => {
    const res = await call('ft_top_merchants', { from: `${THIS_MONTH}-01`, to: TODAY, limit: 5 });
    const dash = (await api('GET', '/api/transactions/summary/dashboard')).body.topMerchants;
    const tool = res.structuredContent.merchants;
    assert.deepEqual(tool.map((m) => [m.merchant, m.total.value]), dash.map((m) => [m.merchant, m.total]));
    assert.equal(tool.find((m) => m.merchant === '가게A').count, 2);
  });

  test('E-7. 기간 비교(span 은 비교 구간)와 현금흐름', async () => {
    // span 은 «비교 구간» 이다. 서버 period 는 차트 단위라 한 단계 어긋난다(month → daily).
    const cmp = await call('ft_compare_periods', { span: 'month' });
    assert.equal(cmp.structuredContent.current, THIS_MONTH);
    assert.equal(cmp.structuredContent.expense.current.value, 50000);
    assert.equal(typeof cmp.structuredContent.expense.diff.value, 'number');
    const yr = await call('ft_compare_periods', { span: 'year' });
    assert.equal(yr.structuredContent.current, THIS_MONTH.slice(0, 4));
    const bad = await mcp.client.callTool({ name: 'ft_compare_periods', arguments: { span: 'monthly' } });
    assert.equal(bad.isError, true);
    const cf = await call('ft_cashflow', { granularity: 'monthly' });
    const p = cf.structuredContent.periods.find((x) => x.period === THIS_MONTH);
    assert.equal(p.expense.value, 50000);
    assert.equal(typeof p.cumulativeNet.value, 'number');
  });

  test('E-8. 새 API 는 잘못된 기간을 400 으로 거부한다', async () => {
    assert.equal((await api('GET', '/api/transactions/summary/budget-status?month=2026-13')).status, 400);
    assert.equal((await api('GET', '/api/transactions/summary/top-merchants')).status, 400);
    assert.equal((await api('GET', '/api/transactions/summary/top-merchants?from=2026-02-01&to=2026-01-01')).status, 400);
  });
});

describe('F. 카드 혜택·전월실적 툴(#742)', () => {
  const F_PORT = PORT + 3;
  const F_BASE = `http://127.0.0.1:${F_PORT}`;
  // #398 회귀 금액. 결제일 25일·마감일 11일 카드, 실적조건 40만원.
  // 청구 이용기간(1/12~2/11)으로 재면 321,394원(미달), 전월 달력월로 재면 403,054원(충족).
  const AS_OF = '2026-02-20';
  let server;
  let mcp;
  let mcpWrite;
  let expenseCat;
  let pmA;
  let cardA;
  let txEarly;

  async function api(method, url, body) {
    const res = await fetch(`${F_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(name, args = {}, conn = mcp) {
    const res = await conn.client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.structuredContent;
  }

  async function addCard(pmName, product, extra = {}) {
    const pm = await api('POST', '/api/payment-methods', { name: pmName, type: '신용' });
    assert.equal(pm.status, 201, pm.text);
    const created = await api('POST', '/api/card-products', {
      payment_method_id: pm.body.id, issuer: '테스트카드사', product_name: product, card_type: '신용', ...extra,
    });
    assert.ok([200, 201].includes(created.status), created.text);
    const list = await api('GET', '/api/card-products');
    return { pm: pm.body.id, card: list.body.data.find((c) => c.product_name === product).id };
  }

  before(async () => {
    server = await startTestServer({ port: F_PORT });
    try {
      expenseCat = (await api('GET', '/api/categories')).body.find((c) => c.major_type === '선택지출').id;
      ({ pm: pmA, card: cardA } = await addCard('테스트A결제수단', '테스트A카드', {
        statement_close_day: 11, billing_cycle_day: 25, prev_month_threshold: 400000,
      }));
      const tiers = await api('PUT', `/api/card-strategy/tiers/${cardA}`, {
        tiers: [{ min_spend: 400000, rate: null, label: '40만 이상', monthly_cap: 20000 }],
      });
      assert.equal(tiers.status, 200, tiers.text);
      const benefit = await api('POST', '/api/card-benefits', {
        card_product_id: cardA, category_id: expenseCat, benefit_type: '할인', rate: 5,
        rule: { kind: 'rate', rate: 5, caps: [{ window: 'transaction', amount: 4000 }] },
        memo: '비밀 혜택 메모',
      });
      assert.ok([200, 201].includes(benefit.status), benefit.text);
      for (const [date, amount] of [['2026-01-05', 81660], ['2026-01-20', 321394]]) {
        const tx = await api('POST', '/api/transactions', {
          date, amount, merchant: '테스트가게', category_id: expenseCat, payment_method_id: pmA,
        });
        assert.equal(tx.status, 201, tx.text);
        if (amount === 81660) txEarly = tx.body.id;
      }
      mcp = await connect({ config: { baseUrl: F_BASE, writeEnabled: false } });
      mcpWrite = await connect({ config: { baseUrl: F_BASE, writeEnabled: true } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (mcpWrite) await mcpWrite.close();
    if (server) server.stop();
  });

  test('F-1. 전월실적은 달력월로 잰다(#398 회귀 금액)', async () => {
    const s = await call('ft_card_thresholds', { asOf: AS_OF });
    assert.deepEqual(s.thresholdPeriod, { from: '2026-01-01', to: '2026-01-31' });
    assert.equal(s.benefitMonth, '2026-02');
    const a = s.cards.find((c) => c.cardProductId === cardA);
    assert.equal(a.spend.value, 403054);
    assert.equal(a.met, true);
    assert.equal(a.remainingToMeet.value, 0);
    assert.equal(a.tier.label, '40만 이상');
    assert.equal(a.tier.monthlyCap.value, 20000);
    assert.ok(s.assumptions.length >= 2);
  });

  test('F-2. 청구월과 전월실적 달은 다른 필드다', async () => {
    const early = await call('ft_card_billing', { purchaseDate: '2026-01-05', paymentMethodId: pmA });
    const late = await call('ft_card_billing', { purchaseDate: '2026-01-20', paymentMethodId: pmA });
    // 두 결제는 청구월이 갈리지만(1월 / 2월) 실적은 같은 1월에 잡혀 2월 혜택 자격을 정한다.
    assert.equal(early.billingMonth, '2026-01');
    assert.equal(late.billingMonth, '2026-02');
    assert.equal(early.resolved, true);
    for (const r of [early, late]) {
      assert.equal(r.thresholdMonth, '2026-01');
      assert.equal(r.benefitMonthAffected, '2026-02');
    }
    const unknown = await call('ft_card_billing', { purchaseDate: '2026-12-31' });
    assert.equal(unknown.resolved, false);
    assert.equal(unknown.benefitMonthAffected, '2027-01');
  });

  test('F-3. 혜택 목록은 규칙을 문장으로 풀고 한도 두 층을 나눠 싣는다', async () => {
    const s = await call('ft_card_benefits', { cardProductId: cardA });
    assert.equal(s.card.productName, '테스트A카드');
    assert.equal(s.card.prevMonthThreshold.value, 400000);
    assert.equal(s.thresholdTiers.length, 1);
    const [b] = s.benefits;
    assert.equal(b.rate, 5);
    assert.deepEqual(b.itemCaps.map((c) => [c.window, c.amount.value]), [['transaction', 4000]]);
    assert.deepEqual(b.cardMonthlyCap.map((c) => [c.tier, c.amount.value]), [['40만 이상', 20000]]);
    assert.match(b.summary, /건당 4,000원까지/);
    assert.match(b.summary, /'40만 이상' 구간 20,000원/);
    assert.equal(hasKeyDeep(s, 'memo'), false);
    const missing = await mcp.client.callTool({ name: 'ft_card_benefits', arguments: { cardProductId: 99999 } });
    assert.equal(missing.isError, true);
  });

  test('F-4. 카드가 1장이면 추천 문장을 내지 않는다', async () => {
    const s = await call('ft_estimate_card_benefit', { amount: 50000, categoryId: expenseCat, paymentStyle: '일시불', asOf: AS_OF });
    assert.equal(s.estimated, true);
    assert.equal(s.comparable, false);
    assert.equal(s.recommendation, null);
    assert.match(s.recommendationNote, /2장 미만/);
    assert.ok(Array.isArray(s.assumptions) && s.assumptions.length > 0);
    assert.equal(s.cards.length, 1);
    assert.equal(s.cards[0].benefit.value, 2500);
  });

  test('F-5. 카드가 2장이면 혜택이 큰 카드를 고르고, 사후 차액을 낸다', async () => {
    const b = await addCard('테스트B결제수단', '테스트B카드');
    const benefit = await api('POST', '/api/card-benefits', {
      card_product_id: b.card, category_id: expenseCat, benefit_type: '적립', rate: 1,
    });
    assert.ok([200, 201].includes(benefit.status), benefit.text);

    const s = await call('ft_estimate_card_benefit', { amount: 50000, categoryId: expenseCat, paymentStyle: '일시불', asOf: AS_OF });
    assert.equal(s.comparable, true);
    assert.equal(s.recommendation.cardProductId, cardA);
    assert.equal(s.recommendation.benefit.value, 2500);

    // 1월 결제는 12월 실적(0원)으로 판정된다. A 는 미달이라 0원, B 는 1% —
    // floor(816.6) + floor(3213.94) = 4,029원.
    const m = await call('ft_card_missed_benefit', { from: '2026-01-01', to: '2026-01-31' });
    assert.equal(m.estimated, true);
    assert.equal(m.comparable, true);
    assert.equal(m.totalGap.value, 4029);
    assert.deepEqual(m.byCard.map((c) => c.cardProductId), [b.card]);
    assert.equal(m.topTransactions[0].actual.cardProductId, cardA);
    assert.equal(m.topTransactions[0].best.cardProductId, b.card);
  });

  test('F-6. 실적에 잡힌 거래를 카드별로 낸다', async () => {
    const s = await call('ft_card_threshold_transactions', { cardProductId: cardA, asOf: AS_OF });
    assert.deepEqual(s.thresholdPeriod, { from: '2026-01-01', to: '2026-01-31' });
    assert.equal(s.cards.length, 1);
    assert.equal(s.cards[0].countedTotal.value, 403054);
    assert.equal(s.cards[0].transactionCount, 2);
    assert.equal(s.cards[0].truncated, false);
    const bad = await mcp.client.callTool({ name: 'ft_card_threshold_transactions', arguments: { cardProductId: 99999 } });
    assert.equal(bad.isError, true);
  });

  test('F-7. 제외 토글은 쓰기 플래그가 있어야 보이고, 감사 로그에 mcp 로 남는다', async () => {
    const hidden = await mcp.client.callTool({ name: 'ft_toggle_threshold_exclusion', arguments: { transactionId: txEarly, excluded: true } });
    assert.equal(hidden.isError, true);
    assert.ok((await mcpWrite.client.listTools()).tools.some((t) => t.name === 'ft_toggle_threshold_exclusion'));

    const ex = await call('ft_toggle_threshold_exclusion', { transactionId: txEarly, excluded: true, reason: '테스트 제외' }, mcpWrite);
    assert.equal(ex.excluded, true);
    let t = await call('ft_card_thresholds', { asOf: AS_OF });
    let a = t.cards.find((c) => c.cardProductId === cardA);
    assert.equal(a.spend.value, 321394);
    assert.equal(a.met, false);
    assert.equal(a.remainingToMeet.value, 78606);

    const log = await api('GET', '/api/audit/log?actor=mcp');
    assert.ok(log.body.data.some((r) => r.table_name === 'card_threshold_exclusions'), log.text.slice(0, 300));

    const back = await call('ft_toggle_threshold_exclusion', { transactionId: txEarly, excluded: false }, mcpWrite);
    assert.equal(back.wasExcluded, true);
    t = await call('ft_card_thresholds', { asOf: AS_OF });
    a = t.cards.find((c) => c.cardProductId === cardA);
    assert.equal(a.spend.value, 403054);
  });
});

describe('G. 자연어 해석·질의 툴과 프롬프트(#745)', () => {
  const G_PORT = PORT + 4;
  const G_BASE = `http://127.0.0.1:${G_PORT}`;
  const TODAY = new Date().toLocaleDateString('sv-SE');
  const THIS_MONTH = TODAY.slice(0, 7);
  let server;
  let mcp;
  let cafe;

  async function api(method, url, body) {
    const res = await fetch(`${G_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(name, args = {}) {
    const res = await mcp.client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.structuredContent;
  }

  before(async () => {
    server = await startTestServer({ port: G_PORT });
    try {
      const cats = (await api('GET', '/api/categories')).body;
      // 시드 분류 이름을 쓴다(합성). 「외식·카페」 「식비」.
      cafe = cats.find((c) => c.name === '외식·카페').id;
      const food = cats.find((c) => c.name === '식비').id;
      const pm = (await api('GET', '/api/payment-methods')).body[0].id;
      const rows = [
        { amount: 12000, merchant: '스타벅스 테스트점', category_id: cafe },
        { amount: 8000, merchant: '스타벅스 테스트2점', category_id: cafe },
        { amount: 30000, merchant: '테스트마트', category_id: food },
        { amount: 50000, merchant: '스타벅스 테스트점', category_id: cafe, payment_style: '할부' },
      ];
      for (const r of rows) {
        const created = await api('POST', '/api/transactions', { date: `${THIS_MONTH}-01`, payment_method_id: pm, ...r });
        assert.equal(created.status, 201, created.text);
      }
      mcp = await connect({ config: { baseUrl: G_BASE, writeEnabled: false } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('G-1. 기간 해석은 이 기기의 오늘을 쓴다', async () => {
    const s = await call('ft_resolve_period', { text: '이번 달' });
    assert.equal(s.today, TODAY);
    assert.deepEqual([s.from, s.to], [`${THIS_MONTH}-01`, TODAY]);
    const bad = await call('ft_resolve_period', { text: '작년 추석 즈음' });
    assert.equal(bad.resolved, false);
  });

  test('G-2. 카테고리 해석은 후보를 주고, 비슷하면 확정하지 않는다', async () => {
    const s = await call('ft_resolve_category', { text: '외식비' });
    assert.equal(s.candidates[0].id, cafe);
    assert.equal(s.ambiguous, false);
    const tie = await call('ft_resolve_category', { text: '밥' });
    assert.equal(tie.ambiguous, true);
    assert.ok(tie.candidates.length >= 2);
    const byMerchant = await call('ft_resolve_category', { text: '스타벅스' });
    assert.equal(byMerchant.candidates[0].id, cafe);
    assert.match(byMerchant.candidates[0].reason, /가맹점/);
  });

  test('G-3. 가맹점 해석은 줄임말을 저장된 이름으로 바꾼다', async () => {
    const s = await call('ft_resolve_merchant', { text: '스벅' });
    assert.equal(s.term, '스타벅스');
    assert.equal(s.candidates.length, 2);
  });

  test('G-4. 질의는 해석 결과와 서버 합계를 함께 낸다(할부 제외)', async () => {
    const s = await call('ft_spending_query', { categoryText: '외식비' });
    assert.equal(s.answered, true);
    assert.deepEqual(s.interpreted.categories.used.map((c) => c.id), [cafe]);
    assert.equal(s.interpreted.period.source, '기본값(이번 달)');
    assert.equal(s.total.value, 20000);
    assert.equal(s.count, 2);
    const byMerchant = await call('ft_spending_query', { merchantText: '스벅', groupBy: 'merchant' });
    assert.equal(byMerchant.total.value, 20000);
    assert.deepEqual(byMerchant.interpreted.merchant.terms, ['스타벅스']);
    // 합계만 물어도 실제로 합산된 가맹점 이름을 싣는다.
    const plain = await call('ft_spending_query', { merchantText: '스벅' });
    assert.deepEqual(plain.interpreted.merchant.matchedMerchants.sort(), ['스타벅스 테스트2점', '스타벅스 테스트점']);
    assert.equal(plain.interpreted.merchant.matchedMerchantCount, 2);
    assert.deepEqual(byMerchant.groups.map((g) => [g.key, g.total.value]),
      [['스타벅스 테스트점', 12000], ['스타벅스 테스트2점', 8000]]);
  });

  test('G-5. 해석이 모호하거나 실패해도 interpreted 는 항상 있고 합계는 없다', async () => {
    const amb = await call('ft_spending_query', { categoryText: '밥' });
    assert.equal(amb.answered, false);
    assert.equal(amb.total, null);
    assert.equal(amb.interpreted.categories.ambiguous, true);
    assert.ok(amb.interpreted.categories.candidates.length >= 2);
    const bad = await call('ft_spending_query', { periodText: '작년 추석 즈음' });
    assert.equal(bad.answered, false);
    assert.equal(bad.interpreted.period.resolved, false);
    const picked = await call('ft_spending_query', { categoryIds: [cafe], from: `${THIS_MONTH}-01`, to: TODAY });
    assert.equal(picked.answered, true);
    assert.equal(picked.total.value, 20000);
  });

  test('G-6. 프롬프트 3개가 있고, 툴 순서를 담는다', async () => {
    const list = await mcp.client.listPrompts();
    assert.deepEqual(list.prompts.map((p) => p.name).sort(), ['budget_check', 'card_month_plan', 'monthly_review']);
    const p = await mcp.client.getPrompt({ name: 'monthly_review', arguments: { month: '지난달' } });
    const text = p.messages[0].content.text;
    assert.match(text, /ft_resolve_period \{ text: "지난달" \}/);
    assert.match(text, /ft_spending_query/);
    await assert.rejects(() => mcp.client.getPrompt({ name: 'nope', arguments: {} }));
  });

  test('G-7. 지출 합계 API 는 모르는 group_by 와 빠진 기간을 400 으로 거부한다', async () => {
    assert.equal((await api('GET', `/api/transactions/summary/spending?from=${THIS_MONTH}-01&to=${TODAY}&group_by=day`)).status, 400);
    assert.equal((await api('GET', '/api/transactions/summary/spending')).status, 400);
    const ok = await api('GET', `/api/transactions/summary/spending?from=${THIS_MONTH}-01&to=${TODAY}&group_by=category`);
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.body.total, 50000);
    // merchant 를 여러 번 주면 하나라도 맞는 결제를 센다.
    const multi = await api('GET', `/api/transactions/summary/spending?from=${THIS_MONTH}-01&to=${TODAY}&merchant=${encodeURIComponent('테스트2점')}&merchant=${encodeURIComponent('테스트마트')}`);
    assert.equal(multi.body.total, 38000);
  });
});

describe('H. 대화형 카드 추천(#747)', () => {
  const H_PORT = PORT + 5;
  const H_BASE = `http://127.0.0.1:${H_PORT}`;
  // 2월 지출이 0원이라 실적 조건 30만원인 A 는 3월에 미달이다.
  // 3월에 A 로 25만원을 써 두어, 10만원 결제면 이번 달(4월 혜택 기준) 실적이 채워진다.
  const AS_OF = '2026-03-10';
  let server;
  let mcp;
  let food;
  let household;
  let cardA;
  let cardB;

  async function api(method, url, body) {
    const res = await fetch(`${H_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(args) {
    const res = await mcp.client.callTool({ name: 'ft_recommend_card', arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.structuredContent;
  }

  async function addCard(pmName, product, extra = {}) {
    const pm = await api('POST', '/api/payment-methods', { name: pmName, type: '신용' });
    assert.equal(pm.status, 201, pm.text);
    const created = await api('POST', '/api/card-products', {
      payment_method_id: pm.body.id, issuer: '테스트카드사', product_name: product, card_type: '신용', ...extra,
    });
    assert.ok([200, 201].includes(created.status), created.text);
    const list = await api('GET', '/api/card-products');
    return { pm: pm.body.id, card: list.body.data.find((c) => c.product_name === product).id };
  }

  async function addBenefit(body) {
    const b = await api('POST', '/api/card-benefits', { benefit_type: '할인', ...body });
    assert.ok([200, 201].includes(b.status), b.text);
  }

  before(async () => {
    server = await startTestServer({ port: H_PORT });
    try {
      const cats = (await api('GET', '/api/categories')).body;
      // 시드 분류(합성): 「식비」, 「생활용품」. «장보기» 는 생활용품 별칭 묶음이다.
      food = cats.find((c) => c.name === '식비').id;
      household = cats.find((c) => c.name === '생활용품').id;
      const a = await addCard('테스트H-A결제수단', '테스트H-A카드', { prev_month_threshold: 300000 });
      cardA = a.card;
      await addBenefit({ card_product_id: cardA, category_id: food, rate: 5, memo: '비밀 메모' });
      const pol = await api('POST', '/api/card-policies', {
        payment_method_id: a.pm, months: 3, policy_type: '무이자', effective_from: '2026-01-01',
      });
      assert.equal(pol.status, 201, pol.text);
      const c = await addCard('테스트H-C결제수단', '테스트H-C카드');
      await addBenefit({ card_product_id: c.card, category_id: household, rate: 3 });
      assert.equal((await api('DELETE', `/api/card-products/${c.card}`)).status, 200);
      for (const [merchant, amount, pm] of [['테스트마트 본점', 20000, c.pm], ['다른가게', 250000, a.pm]]) {
        const tx = await api('POST', '/api/transactions', {
          date: merchant === '다른가게' ? '2026-03-05' : '2026-03-02', amount, merchant, category_id: food, payment_method_id: pm,
        });
        assert.equal(tx.status, 201, tx.text);
      }
      mcp = await connect({ config: { baseUrl: H_BASE, writeEnabled: false } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('H-1. 활성 카드가 1장이면 순위 없이, 해석과 미달 사유를 낸다(비활성 카드 제외)', async () => {
    const s = await call({ purchaseText: '테스트마트 장보기', amount: 100000, date: AS_OF });
    assert.equal(s.estimated, true);
    assert.equal(s.comparable, false);
    assert.equal(s.recommendation, null);
    assert.deepEqual(s.ranking.map((r) => r.cardProductId), [cardA]);
    assert.equal(s.ranking[0].rank, null);
    assert.equal(s.ranking[0].benefit.value, 0);
    assert.match(s.ranking[0].reason, /전월실적 미달/);
    assert.match(s.ranking[0].thresholdStatus, /300,000원 부족/);
    assert.match(s.ranking[0].appliedRule, /5%/);
    // 가맹점의 지난 거래 분류(식비)와 말의 분류(생활용품)가 달라 확신이 낮다.
    assert.equal(s.interpreted.merchant, '테스트마트 본점');
    assert.equal(s.interpreted.categoryId, food);
    assert.equal(s.interpreted.how, 'merchant-history(exact)');
    assert.equal(s.interpreted.confidence, '낮음');
    assert.deepEqual(s.alternatives.map((a) => a.categoryId), [household]);
    // 이번 달 25만원 + 이 결제 10만원 → 실적 30만원을 채운다. 추천이 아니라 정보다.
    assert.deepEqual(s.alsoConsider.map((x) => [x.cardProductId, x.kind]), [[cardA, 'meets-threshold']]);
    assert.ok(!hasKeyDeep(s, 'memo'));
  });

  test('H-2. 카드가 2장이면 혜택이 큰 카드를 고르고 적용 규칙을 문장으로 낸다', async () => {
    ({ card: cardB } = await addCard('테스트H-B결제수단', '테스트H-B카드'));
    await addBenefit({ card_product_id: cardB, merchant_pattern: '테스트마트', rate: 1 });
    const s = await call({ purchaseText: '테스트마트 장보기', amount: 100000, date: AS_OF });
    assert.equal(s.comparable, true);
    assert.equal(s.recommendation.cardProductId, cardB);
    assert.equal(s.ranking[0].cardProductId, cardB);
    assert.equal(s.ranking[0].rank, 1);
    assert.equal(s.ranking[0].benefit.value, 1000);
    assert.equal(s.ranking[0].reason, null);
    assert.equal(typeof s.ranking[0].appliedRule, 'string');
    assert.match(s.ranking[1].reason, /전월실적 미달/);
  });

  test('H-3. 해외 말이 있으면 해외로 계산하고 수수료 미반영을 알린다', async () => {
    const s = await call({ purchaseText: '해외직구 신발', amount: 50000, date: AS_OF });
    assert.equal(s.interpreted.isOverseas, true);
    assert.equal(s.interpreted.overseasHow, 'text(해외)');
    assert.ok(s.caveats.some((c) => /수수료/.test(c)));
    const domestic = await call({ purchaseText: '해외직구 신발', amount: 50000, date: AS_OF, isOverseas: false });
    assert.equal(domestic.interpreted.isOverseas, false);
    assert.equal(domestic.interpreted.overseasHow, 'given');
  });

  test('H-4. 할부면 카드마다 그 개월 수의 무이자 정책을 싣는다', async () => {
    const s = await call({ purchaseText: '테스트마트', amount: 100000, date: AS_OF, installmentMonths: 3 });
    assert.equal(s.interpreted.paymentStyle, '할부');
    const a = s.ranking.find((r) => r.cardProductId === cardA);
    const b = s.ranking.find((r) => r.cardProductId === cardB);
    assert.equal(a.installment.note, '3개월 무이자');
    assert.equal(b.installment.policy, null);
    assert.ok(s.caveats.some((c) => /할부 수수료/.test(c)));
  });

  test('H-5. 분류를 주면 해석을 건너뛰고 대안을 내지 않는다', async () => {
    const s = await call({ purchaseText: '테스트마트 장보기', amount: 100000, date: AS_OF, categoryId: household });
    assert.equal(s.interpreted.categoryId, household);
    assert.equal(s.interpreted.confidence, '높음');
    assert.deepEqual(s.alternatives, []);
  });
});

describe('I. 거래·카테고리 쓰기 툴(#741)', () => {
  const I_PORT = PORT + 6;
  const I_BASE = `http://127.0.0.1:${I_PORT}`;
  let server;
  let mcp;
  let mcpWrite;
  let food;
  let pm;

  async function api(method, url, body) {
    const res = await fetch(`${I_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(name, args, conn = mcpWrite) {
    const res = await conn.client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.structuredContent;
  }

  async function callError(name, args) {
    const res = await mcpWrite.client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, JSON.stringify(res.structuredContent));
    return res.content[0].text;
  }

  before(async () => {
    server = await startTestServer({ port: I_PORT });
    try {
      food = (await api('GET', '/api/categories')).body.find((c) => c.name === '식비').id;
      pm = (await api('GET', '/api/payment-methods')).body[0].id;
      mcp = await connect({ config: { baseUrl: I_BASE, writeEnabled: false } });
      mcpWrite = await connect({ config: { baseUrl: I_BASE, writeEnabled: true } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (mcpWrite) await mcpWrite.close();
    if (server) server.stop();
  });

  test('I-1. 쓰기 플래그가 없으면 쓰기 툴은 목록에 없고, 있으면 오른다', async () => {
    const off = (await mcp.client.listTools()).tools.map((t) => t.name);
    const on = (await mcpWrite.client.listTools()).tools.map((t) => t.name);
    for (const name of ['ft_create_transaction', 'ft_update_transaction', 'ft_delete_transaction', 'ft_set_category_budget', 'ft_undo']) {
      assert.ok(!off.includes(name), name);
      assert.ok(on.includes(name), name);
    }
    assert.ok(off.includes('ft_list_undoable'));
  });

  test('I-2. 거래 추가: mcp 로 감사 로그에 남고 actionId 를 돌려주며 메모는 응답에 없다', async () => {
    const s = await call('ft_create_transaction', {
      date: '2026-04-02', amount: 12000, merchant: '테스트식당', categoryId: food, paymentMethodId: pm, memo: '비밀 메모',
    });
    assert.ok(s.id);
    assert.equal(s.transaction.amount.value, 12000);
    assert.equal(s.transaction.origin, 'manual');
    assert.ok(!hasKeyDeep(s, 'memo'));
    const log = (await api('GET', '/api/audit/log?actor=mcp&limit=50')).body.data;
    const row = log.find((e) => e.table_name === 'transactions' && e.row_id === s.id);
    assert.equal(row.action_id, s.actionId);
  });

  test('I-3. 지운 카테고리·없는 결제수단으로는 만들지 않는다(#677 구멍을 넓히지 않음)', async () => {
    const created = await api('POST', '/api/categories', { major_type: '선택지출', name: '테스트 지울 분류' });
    assert.ok([200, 201].includes(created.status), created.text);
    const id = created.body.id;
    assert.equal((await api('DELETE', `/api/categories/${id}`)).status, 200);
    const before = (await api('GET', '/api/transactions?from=2026-04-01&to=2026-04-30')).body;
    assert.match(await callError('ft_create_transaction', { date: '2026-04-03', amount: 1000, categoryId: id }), /지운 카테고리/);
    assert.match(await callError('ft_create_transaction', { date: '2026-04-03', amount: 1000, categoryId: food, paymentMethodId: 999999 }), /결제수단/);
    const after = (await api('GET', '/api/transactions?from=2026-04-01&to=2026-04-30')).body;
    assert.equal((after.data || after).length, (before.data || before).length);
  });

  test('I-4. 거래 고치기: 준 필드만 바뀌고 메모는 그대로다', async () => {
    const made = await call('ft_create_transaction', { date: '2026-04-05', amount: 5000, merchant: '테스트카페', categoryId: food, memo: '남아야 할 메모' });
    const s = await call('ft_update_transaction', { id: made.id, amount: 6000 });
    assert.equal(s.before.amount.value, 5000);
    assert.equal(s.after.amount.value, 6000);
    assert.equal(s.after.merchant, '테스트카페');
    assert.ok(s.actionId && s.actionId !== made.actionId);
    assert.ok(!hasKeyDeep(s, 'memo'));
    assert.equal((await api('GET', `/api/transactions/${made.id}`)).body.memo, '남아야 할 메모');
  });

  test('I-5. 파생 거래는 라우트의 거부 문장이 그대로 돌아온다', async () => {
    const inst = await api('POST', '/api/installments', {
      purchase_date: '2026-04-01', merchant: '테스트할부', total_amount: 300000, months: 3,
      monthly_amount: 100000, payment_method_id: pm, start_billing_month: '2026-05',
    });
    assert.equal(inst.status, 201, inst.text);
    const list = await api('GET', '/api/transactions?from=2026-05-01&to=2026-07-31');
    const derived = (list.body.data || list.body).find((t) => t.origin === 'installment');
    assert.ok(derived, '할부 회차 거래가 없다');
    assert.match(await callError('ft_update_transaction', { id: derived.id, amount: 1 }), /할부 화면에서 고칠 수 있어요/);
    assert.match(await callError('ft_delete_transaction', { id: derived.id }), /할부 화면에서 고칠 수 있어요/);
    assert.equal((await api('GET', `/api/transactions/${derived.id}`)).status, 200);
  });

  test('I-6. 지운 거래를 actionId 로 되살린다. 사람이 한 작업은 MCP 로 되돌리지 않는다', async () => {
    const made = await call('ft_create_transaction', { date: '2026-04-06', amount: 7000, categoryId: food });
    const del = await call('ft_delete_transaction', { id: made.id });
    assert.equal(del.deleted, true);
    assert.equal((await api('GET', `/api/transactions/${made.id}`)).status, 404);
    const list = await call('ft_list_undoable', { limit: 5 }, mcp);
    assert.equal(list.actions[0].actionId, del.actionId);
    assert.ok(!hasKeyDeep(list, 'before_json'));
    const u = await call('ft_undo', { actionId: del.actionId });
    assert.equal(u.undone, true);
    assert.equal((await api('GET', `/api/transactions/${made.id}`)).status, 200);

    const userTx = await api('POST', '/api/transactions', { date: '2026-04-07', amount: 1000, category_id: food });
    const userLog = (await api('GET', '/api/audit/log?actor=user&limit=10')).body.data;
    const userAction = userLog.find((e) => e.row_id === userTx.body.id).action_id;
    assert.match(await callError('ft_undo', { actionId: userAction }), /사람이 한 작업/);
    assert.equal((await api('GET', `/api/transactions/${userTx.body.id}`)).status, 200);
  });

  test('I-7. 예산 바꾸기와 되돌리기', async () => {
    const s = await call('ft_set_category_budget', { categoryId: food, monthlyBudget: 300000 });
    assert.equal(s.after.value, 300000);
    const cat = (await api('GET', '/api/categories')).body.find((c) => c.id === food);
    assert.equal(cat.monthly_budget, 300000);
    assert.equal(cat.name, '식비');
    await call('ft_undo', { actionId: s.actionId });
    const back = (await api('GET', '/api/categories')).body.find((c) => c.id === food);
    assert.equal(back.monthly_budget, s.before.value);
  });
});

describe('J. 예산 점검과 월말 추정(#750)', () => {
  const J_PORT = PORT + 7;
  const J_BASE = `http://127.0.0.1:${J_PORT}`;
  // 날짜에 묶이지 않게 지난달·다음 달은 먼 달을 쓴다. 이번 달 검사는 응답의 today 로 계산한다.
  const PAST = '2020-03';
  const FUTURE = '2099-02';
  let server;
  let mcp;
  let food;
  let household;

  async function api(method, url, body) {
    const res = await fetch(`${J_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(args) {
    const res = await mcp.client.callTool({ name: 'ft_budget_status', arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.structuredContent;
  }

  before(async () => {
    server = await startTestServer({ port: J_PORT });
    try {
      const cats = (await api('GET', '/api/categories')).body;
      const f = cats.find((c) => c.name === '식비');
      const h = cats.find((c) => c.name === '생활용품');
      food = f.id;
      household = h.id;
      for (const [c, budget] of [[f, 100000], [h, 50000]]) {
        const r = await api('PUT', `/api/categories/${c.id}`, {
          name: c.name, major_type: c.major_type, monthly_budget: budget, is_active: 1,
        });
        assert.equal(r.status, 200, r.text);
      }
      const pm = await api('POST', '/api/payment-methods', { name: '테스트J결제수단', type: '신용' });
      assert.equal(pm.status, 201, pm.text);
      const today = (await api('GET', '/api/transactions/summary/budget-projection')).body.today;
      for (const [date, amount] of [[`${PAST}-10`, 85000], [`${FUTURE}-10`, 60000], [today, 10000]]) {
        const tx = await api('POST', '/api/transactions', {
          date, amount, merchant: '테스트J가게', category_id: food, payment_method_id: pm.body.id, memo: '비밀 메모',
        });
        assert.equal(tx.status, 201, tx.text);
      }
      const rule = await api('POST', '/api/recurring-rules', {
        name: '테스트J반복', category_id: food, merchant: '테스트J반복가게', amount: 30000, day_of_month: 5,
        payment_method_id: pm.body.id, payment_style: '해당없음', freq: 'monthly', interval: 1, starts_on: '2099-01-01',
      });
      assert.equal(rule.status, 201, rule.text);
      mcp = await connect({ config: { baseUrl: J_BASE, writeEnabled: false } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('J-1. 지난달: 판정은 화면 규칙, 추세 0, 월말 추정 = 쓴 돈', async () => {
    const s = await call({ month: PAST });
    assert.equal(s.monthState, 'past');
    assert.equal(s.remainingDays, 0);
    const c = s.categories.find((x) => x.categoryId === food);
    assert.equal(c.spent.value, 85000);
    assert.equal(c.ratio, 0.85);
    assert.equal(c.level, 'caution');
    assert.equal(c.remaining.value, 15000);
    assert.equal(c.projection.trendAhead.value, 0);
    assert.equal(c.projection.projectedMonthEnd.value, 85000);
    assert.equal(c.dailyAllowanceLeft, null);
    assert.ok(s.categories.some((x) => x.categoryId === household), '예산 있는 분류는 지출이 없어도 나온다');
  });

  test('J-2. onlyAtRisk 면 주의·초과만 남긴다', async () => {
    const s = await call({ month: PAST, onlyAtRisk: true });
    assert.deepEqual(s.categories.map((x) => x.categoryId), [food]);
  });

  test('J-3. 다음 달: 기록된 회차와 반복 예정분을 나눠 싣고, 추세는 모른다', async () => {
    const s = await call({ month: FUTURE });
    assert.equal(s.monthState, 'future');
    const c = s.categories.find((x) => x.categoryId === food);
    assert.equal(c.spent.value, 60000);
    assert.equal(c.level, 'normal');
    assert.equal(c.projection.spentToDate.value, 0);
    assert.equal(c.projection.scheduledAhead.recordedAhead.value, 60000);
    assert.equal(c.projection.scheduledAhead.recurring.value, 30000);
    assert.equal(c.projection.trendAhead, null);
    assert.equal(c.projection.projectedMonthEnd, null);
    assert.equal(c.projection.committedLevel, 'caution');
    // 지금은 normal 이어도 정해진 지출로 주의에 들어가면 onlyAtRisk 에 남는다.
    const risky = await call({ month: FUTURE, onlyAtRisk: true });
    assert.deepEqual(risky.categories.map((x) => x.categoryId), [food]);
  });

  test('J-4. 이번 달: 추세 = 오늘까지 직접 입력 지출의 하루 평균 × 남은 날', async () => {
    const s = await call({});
    assert.equal(s.monthState, 'current');
    const day = Number(s.today.slice(8, 10));
    assert.equal(s.remainingDays, s.daysInMonth - day);
    const c = s.categories.find((x) => x.categoryId === food);
    assert.equal(c.projection.spentToDate.value, 10000);
    assert.equal(c.projection.trendAhead.value, Math.round(10000 / day * s.remainingDays));
    if (s.remainingDays > 0) {
      assert.equal(c.dailyAllowanceLeft.value, Math.floor((100000 - 10000) / s.remainingDays));
    } else {
      assert.equal(c.dailyAllowanceLeft, null);
    }
  });

  test('J-5. 메모는 내보내지 않는다', async () => {
    const res = await mcp.client.callTool({ name: 'ft_budget_status', arguments: { month: PAST } });
    assert.equal(hasKeyDeep(res.structuredContent, 'memo'), false);
    assert.ok(!res.content[0].text.includes('비밀'));
  });

  test('J-6. API 는 spent = spentToDate + recordedAhead 를 지킨다', async () => {
    for (const month of [PAST, FUTURE]) {
      const r = await api('GET', `/api/transactions/summary/budget-projection?month=${month}`);
      assert.equal(r.status, 200, r.text);
      for (const row of r.body.data) assert.equal(row.spent, row.spentToDate + row.recordedAhead);
    }
    const bad = await api('GET', '/api/transactions/summary/budget-projection?month=2026-13');
    assert.equal(bad.status, 400);
  });
});

describe('K. 미분류 가맹점 분류(#746)', () => {
  const K_PORT = PORT + 8;
  const K_BASE = `http://127.0.0.1:${K_PORT}`;
  let server;
  let mcp;
  let uncat;
  let food;
  let household;

  async function api(method, url, body) {
    const res = await fetch(`${K_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(name, args) {
    const res = await mcp.client.callTool({ name, arguments: args });
    return res;
  }

  function auditRows() {
    const Database = require('better-sqlite3');
    const db = new Database(server.dbPath, { readonly: true });
    try { return db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n; } finally { db.close(); }
  }

  before(async () => {
    server = await startTestServer({ port: K_PORT });
    try {
      const made = await api('POST', '/api/categories', { major_type: '미분류', name: '미분류' });
      assert.ok([200, 201].includes(made.status), made.text);
      const cats = (await api('GET', '/api/categories')).body;
      uncat = cats.find((c) => c.major_type === '미분류').id;
      food = cats.find((c) => c.name === '식비').id;
      household = cats.find((c) => c.name === '생활용품').id;
      for (const [date, merchant, amount] of [
        ['2026-02-01', '테스트K배달', 15000], ['2026-02-03', '테스트K배달', 25000], ['2026-02-04', '테스트K잡화', 7000],
      ]) {
        const tx = await api('POST', '/api/transactions', { date, amount, merchant, category_id: uncat, memo: '비밀 메모' });
        assert.equal(tx.status, 201, tx.text);
      }
      mcp = await connect({ config: { baseUrl: K_BASE, writeEnabled: true } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('K-1. 미분류를 가맹점별로 묶어 내고 메모는 싣지 않는다', async () => {
    const res = await call('ft_list_uncategorized', {});
    assert.ok(!res.isError, res.content[0].text);
    const s = res.structuredContent;
    assert.deepEqual(s.merchants.map((m) => [m.merchant, m.count, m.total.value]), [['테스트K배달', 2, 40000], ['테스트K잡화', 1, 7000]]);
    assert.equal(hasKeyDeep(s, 'memo'), false);
    assert.ok(!res.content[0].text.includes('비밀'));
  });

  test('K-2. 미리보기는 감사 로그를 늘리지 않고, 적용은 작업 하나로 남아 실행취소 한 번에 돌아간다', async () => {
    const assignments = [
      { merchant: '테스트K배달', categoryId: food, remember: true },
      { merchant: '테스트K잡화', categoryId: household },
    ];
    const before = auditRows();
    const p = await call('ft_categorize_preview', { assignments });
    assert.ok(!p.isError, p.content[0].text);
    assert.equal(auditRows(), before);
    assert.equal(p.structuredContent.count, 3);
    assert.equal(p.structuredContent.amount.value, 47000);

    const a = await call('ft_categorize_apply', { assignments, previewToken: p.structuredContent.previewToken });
    assert.ok(!a.isError, a.content[0].text);
    assert.equal(a.structuredContent.updated, 3);
    assert.equal(a.structuredContent.remembered, 1);
    const log = await api('GET', '/api/audit/log?actor=mcp&limit=50');
    const ids = new Set(log.body.data.map((r) => r.action_id));
    assert.deepEqual([...ids], [a.structuredContent.actionId]);

    const undo = await api('POST', '/api/audit/undo', { action_id: a.structuredContent.actionId });
    assert.equal(undo.status, 200, undo.text);
    const left = await call('ft_list_uncategorized', {});
    assert.equal(left.structuredContent.transactionCount, 3);
  });

  test('K-3. 미리보기 뒤 대상이 바뀌면 적용이 거부된다', async () => {
    const assignments = [{ merchant: '테스트K잡화', categoryId: household }];
    const p = await call('ft_categorize_preview', { assignments });
    const tx = await api('POST', '/api/transactions', { date: '2026-02-05', amount: 1000, merchant: '테스트K잡화', category_id: uncat });
    assert.equal(tx.status, 201, tx.text);
    const a = await call('ft_categorize_apply', { assignments, previewToken: p.structuredContent.previewToken });
    assert.equal(a.isError, true);
    assert.match(a.content[0].text, /달라졌어요/);
  });

  test('K-4. 쓰기 플래그가 꺼져 있으면 적용 툴은 없고 미리보기는 있다', async () => {
    const ro = await connect({ config: { baseUrl: K_BASE, writeEnabled: false } });
    try {
      const names = (await ro.client.listTools()).tools.map((t) => t.name);
      assert.ok(names.includes('ft_categorize_preview'));
      assert.ok(!names.includes('ft_categorize_apply'));
    } finally {
      await ro.close();
    }
  });
});

describe('L. 반복 거래·구독 툴(#744)', () => {
  const L_PORT = PORT + 9;
  const L_BASE = `http://127.0.0.1:${L_PORT}`;
  let server;
  let mcp;
  let food;
  let salary;
  let saving;
  let pm;

  async function api(method, url, body) {
    const res = await fetch(`${L_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function call(name, args) {
    const res = await mcp.client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.structuredContent;
  }

  function ymdMonthsAgo(n, day) {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  before(async () => {
    server = await startTestServer({ port: L_PORT });
    try {
      const cats = (await api('GET', '/api/categories')).body;
      food = cats.find((c) => c.name === '식비').id;
      salary = cats.find((c) => c.name === '급여').id;
      saving = cats.find((c) => c.name === '목돈저축').id;
      const p = await api('POST', '/api/payment-methods', { name: '테스트L결제수단', type: '신용' });
      assert.equal(p.status, 201, p.text);
      pm = p.body.id;
      // 오늘 시작하는 규칙(오늘 유효, 따라잡기가 거의 만들지 않음). 월 환산 규칙을 본다.
      // 수입·저축 규칙은 지출 합에서 빠져야 한다.
      for (const [merchant, amount, freq, extra, categoryId = food] of [
        ['테스트L월구독', 12000, 'monthly', {}],
        ['테스트L연회비', 120000, 'yearly', { month_of_year: 3 }],
        ['테스트L일일', 1000, 'daily', {}],
        ['테스트L월급', 2000000, 'monthly', {}, salary],
        ['테스트L적금', 300000, 'monthly', {}, saving],
        // 켜져 있지만 기간이 끝난 규칙. 합계에 들어가면 안 된다(#837).
        ['테스트L끝난규칙', 50000, 'monthly', { starts_on: '2026-01-05', ends_on: '2026-01-31' }],
      ]) {
        const r = await api('POST', '/api/recurring-rules', {
          category_id: categoryId, merchant, amount, day_of_month: 5, payment_method_id: pm,
          freq, interval: 1, starts_on: ymdMonthsAgo(0, new Date().getDate()), memo: '비밀 메모', ...extra,
        });
        assert.equal(r.status, 201, r.text);
      }
      // 서로 다른 세 달에 같은 금액 — 반복 후보
      for (const n of [3, 2, 1]) {
        const tx = await api('POST', '/api/transactions', {
          date: ymdMonthsAgo(n, 10), amount: 9900, merchant: '테스트L스트리밍', category_id: food, payment_method_id: pm,
        });
        assert.equal(tx.status, 201, tx.text);
      }
      mcp = await connect({ config: { baseUrl: L_BASE, writeEnabled: true } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('L-1. 규칙마다 월 환산액을 내고 합을 준다. 메모는 싣지 않는다', async () => {
    const s = await call('ft_recurring_rules', {});
    const by = Object.fromEntries(s.rules.map((r) => [r.merchant, r.monthlyEquivalent.value]));
    assert.equal(by['테스트L월구독'], 12000);
    assert.equal(by['테스트L연회비'], 10000);
    assert.equal(by['테스트L일일'], Math.round((1000 * 365) / 12));
    const spending = 12000 + 10000 + Math.round((1000 * 365) / 12);
    assert.equal(s.activeMonthly.spending.value, spending);
    assert.equal(s.activeMonthly.income.value, 2000000);
    assert.equal(s.activeMonthly.savings.value, 300000);
    assert.deepEqual(
      Object.fromEntries(Object.entries(s.activeMonthly.byMajorType).map(([k, v]) => [k, v.value])),
      { 변동필수: spending, 수입: 2000000, 저축: 300000 },
    );
    const ended = s.rules.find((r) => r.merchant === '테스트L끝난규칙');
    assert.equal(ended.isActive, true);
    assert.equal(ended.inEffect, false, '켜져 있어도 기간이 끝나면 합계에서 빠진다');
    assert.equal(s.activeCount, 5);
    assert.equal(hasKeyDeep(s, 'memo'), false);
  });

  test('L-2. 후보는 고정 금액이면 recommended, 거절하면 다시 안 나온다', async () => {
    const s = await call('ft_recurring_suggestions', {});
    const c = s.candidates.find((x) => x.merchant === '테스트L스트리밍');
    assert.ok(c, JSON.stringify(s.candidates));
    assert.equal(c.recommended, true);
    assert.equal(c.amount.value, 9900);
    await call('ft_dismiss_recurring_suggestion', { merchant: '테스트L스트리밍' });
    const after2 = await call('ft_recurring_suggestions', {});
    assert.ok(!after2.candidates.some((x) => x.merchant === '테스트L스트리밍'));
    assert.equal((await api('POST', '/api/recurring-rules/suggestions/restore', { merchant: '테스트L스트리밍' })).status, 200);
  });

  test('L-3. 등록은 기본 dryRun 이라 규칙을 만들지 않고, 만들 거래 수를 먼저 낸다', async () => {
    const before = (await api('GET', '/api/recurring-rules?include_inactive=1')).body.length;
    const args = { merchant: '테스트L스트리밍', amount: 9900, dayOfMonth: 1, categoryId: food, paymentMethodId: pm, startsOn: ymdMonthsAgo(2, 1) };
    const d = await call('ft_accept_recurring_suggestion', args);
    assert.equal(d.dryRun, true);
    assert.equal(d.willCreate.count, 3);
    assert.equal(d.willCreate.total.value, 29700);
    assert.equal((await api('GET', '/api/recurring-rules?include_inactive=1')).body.length, before);
  });

  test('L-4. 프리뷰가 센 수와 실제 따라잡기가 만든 수가 같다', async () => {
    const args = { merchant: '테스트L따라잡기', amount: 5000, dayOfMonth: 15, categoryId: food, paymentMethodId: pm, startsOn: ymdMonthsAgo(4, 1) };
    const d = await call('ft_accept_recurring_suggestion', args);
    const made = await call('ft_accept_recurring_suggestion', { ...args, dryRun: false });
    assert.equal(made.dryRun, false);
    assert.equal(made.willCreate.count, d.willCreate.count);
    const run = await api('POST', '/api/recurring-rules/catchup/run', {});
    assert.equal(run.status, 200, run.text);
    const detail = run.body.details.find((x) => x.rule_id === made.ruleId);
    assert.equal(detail ? detail.created : 0, d.willCreate.count);
  });

  test('L-5. 이번 달 미처리 규칙을 낸다', async () => {
    const s = await call('ft_recurring_due', {});
    assert.ok(s.rules.some((r) => r.merchant === '테스트L따라잡기'));
    // 월급·적금 규칙이 지출 합에 섞이지 않는다.
    const sum = (pred) => s.rules.filter(pred).reduce((t, r) => t + r.amount.value, 0);
    assert.equal(s.totals.spending.value, sum((r) => r.majorType !== '수입' && r.majorType !== '저축'));
    assert.equal(s.totals.income.value, sum((r) => r.majorType === '수입'));
    assert.ok(s.rules.every((r) => r.majorType), '규칙마다 대분류가 붙는다');
  });

  test('L-7. 이름이 비슷한 규칙이 있으면 후보에 표시하고 권하지 않으며, 등록 미리보기에서도 알린다', async () => {
    const r = await api('POST', '/api/recurring-rules', {
      category_id: food, merchant: '테스트L스트리밍 (프리미엄)', amount: 9900, day_of_month: 10, payment_method_id: pm,
      freq: 'monthly', interval: 1, starts_on: '2099-01-10',
    });
    assert.equal(r.status, 201, r.text);
    const s = await call('ft_recurring_suggestions', {});
    const c = s.candidates.find((x) => x.merchant === '테스트L스트리밍');
    assert.deepEqual(c.similarRules, [{ ruleId: r.body.id, merchant: '테스트L스트리밍 (프리미엄)', isActive: true }]);
    assert.equal(c.recommended, false);
    const d = await call('ft_accept_recurring_suggestion', {
      merchant: '테스트L스트리밍', amount: 9900, dayOfMonth: 10, categoryId: food, startsOn: '2099-01-10',
    });
    assert.equal(d.similarRules.length, 1);
    assert.match(d.next, /비슷한 규칙/);
  });

  test('L-6. 쓰기 플래그가 꺼져 있으면 등록·거절 툴은 없다', async () => {
    const ro = await connect({ config: { baseUrl: L_BASE, writeEnabled: false } });
    try {
      const names = (await ro.client.listTools()).tools.map((t) => t.name);
      assert.ok(names.includes('ft_recurring_suggestions'));
      assert.ok(!names.includes('ft_accept_recurring_suggestion'));
      assert.ok(!names.includes('ft_dismiss_recurring_suggestion'));
    } finally {
      await ro.close();
    }
  });
});

describe('M. 영수증·명세서·문자 초안 입력(#748)', () => {
  const M_PORT = PORT + 10;
  const M_BASE = `http://127.0.0.1:${M_PORT}`;
  let server;
  let mcp;
  const rows = [
    { date: '2026-04-02', amount: 6000, merchant: '테스트M분식' },
    { date: '2026-04-03', amount: 240000, merchant: '테스트M가전', installmentMonths: 3 },
  ];

  async function call(name, args) {
    return mcp.client.callTool({ name, arguments: args });
  }

  before(async () => {
    server = await startTestServer({ port: M_PORT });
    try {
      mcp = await connect({ config: { baseUrl: M_BASE, writeEnabled: true } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (server) server.stop();
  });

  test('M-1. 초안 스키마에 카드번호·승인번호·계좌번호 자리가 없다', () => {
    for (const name of ['ft_import_draft_preview', 'ft_import_draft_commit']) {
      const t = TOOLS.find((x) => x.name === name);
      const item = t.inputSchema.properties.rows.items;
      assert.equal(item.additionalProperties, false);
      for (const k of Object.keys(item.properties)) assert.ok(!/card|approval|account/i.test(k), k);
    }
  });

  test('M-2. 미리보기 → 저장, 할부 행은 저장 대상에서 빠지고 actor=mcp 로 남는다', async () => {
    const p = await call('ft_import_draft_preview', { source: 'receipt', rows });
    assert.ok(!p.isError, p.content[0].text);
    assert.deepEqual(p.structuredContent.saveable, [0]);
    assert.deepEqual(p.structuredContent.installments, [1]);
    const c = await call('ft_import_draft_commit', { source: 'receipt', rows, include: [0], previewToken: p.structuredContent.previewToken });
    assert.ok(!c.isError, c.content[0].text);
    assert.equal(c.structuredContent.imported, 1);
    const log = await (await fetch(`${M_BASE}/api/audit/log?actor=mcp&limit=50`)).json();
    assert.ok(log.data.some((r) => r.action_id === c.structuredContent.actionId && r.table_name === 'transactions'));
    const inst = await call('ft_import_draft_commit', { source: 'receipt', rows, include: [1], previewToken: p.structuredContent.previewToken });
    assert.equal(inst.isError, true);
  });

  test('M-3. 쓰기 플래그가 꺼져 있으면 저장 툴은 없다', async () => {
    const ro = await connect({ config: { baseUrl: M_BASE, writeEnabled: false } });
    try {
      const names = (await ro.client.listTools()).tools.map((t) => t.name);
      assert.ok(names.includes('ft_import_draft_preview'));
      assert.ok(!names.includes('ft_import_draft_commit'));
    } finally {
      await ro.close();
    }
  });
});

describe('N. 평소와 다른 결제(#749)', () => {
  const N_PORT = PORT + 11;
  const N_BASE = `http://127.0.0.1:${N_PORT}`;
  let server;
  let mcp;
  let mcpWrite;
  let food;

  async function api(method, url, body) {
    const res = await fetch(`${N_BASE}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  }

  async function addTx(date, amount, merchant, extra = {}) {
    const r = await api('POST', '/api/transactions', { date, amount, merchant, category_id: food, ...extra });
    assert.equal(r.status, 201, r.text);
    return r.body.id;
  }

  async function list(args = {}) {
    const res = await mcp.client.callTool({ name: 'ft_list_anomalies', arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return res.structuredContent;
  }

  before(async () => {
    server = await startTestServer({ port: N_PORT });
    try {
      food = (await api('GET', '/api/categories')).body.find((c) => c.name === '식비').id;
      for (const d of ['2026-01-05', '2026-01-12', '2026-01-19', '2026-01-26']) await addTx(d, 9000, '테스트N국밥');
      const spikeId = await addTx('2026-02-03', 45000, '테스트N국밥', { memo: '비밀 메모' });
      await addTx('2026-02-10', 300000, '테스트N가전');
      // 승인번호는 가져오기로만 들어온다. 겹치면 무결성 검사 표본에 그 번호가 실리므로
      // 테스트 DB 에 직접 넣어 새지 않는지 본다.
      const stationery = await addTx('2025-12-01', 1000, '테스트N문구');
      const Database = require('better-sqlite3');
      const raw = new Database(server.dbPath);
      try {
        raw.prepare('UPDATE transactions SET approval_number = ? WHERE id IN (?, ?)').run('87654321', spikeId, stationery);
      } finally {
        raw.close();
      }
      mcp = await connect({ config: { baseUrl: N_BASE, writeEnabled: false } });
      mcpWrite = await connect({ config: { baseUrl: N_BASE, writeEnabled: true } });
    } catch (e) {
      server.stop();
      throw e;
    }
  });

  after(async () => {
    if (mcp) await mcp.close();
    if (mcpWrite) await mcpWrite.close();
    if (server) server.stop();
  });

  test('N-1. 이상 결제를 근거와 함께 내고, 금액은 정수·문자열로 준다', async () => {
    const s = await list({ from: '2026-02-01', to: '2026-02-28' });
    assert.deepEqual(s.anomalies.map((a) => a.kind).sort(), ['amount_spike', 'new_merchant_large']);
    const spike = s.anomalies.find((a) => a.kind === 'amount_spike');
    assert.deepEqual(spike.evidence.median, { value: 9000, formatted: '9,000원' });
    assert.equal(spike.evidence.ratio, 5);
    assert.match(spike.explanation, /중앙값 9,000원/);
    assert.equal(s.dismissedCount, 0);
  });

  test('N-2. 메모·승인번호를 내보내지 않는다', async () => {
    const s = await list({ from: '2026-02-01' });
    assert.equal(hasKeyDeep(s, 'memo'), false);
    assert.equal(hasKeyDeep(s, 'approval_number'), false);
    // 무결성 검사 표본에는 승인번호가 섞여 있어 이름·건수만 낸다.
    assert.deepEqual(s.integrityIssues.find((i) => i.name === '중복 승인번호'), { name: '중복 승인번호', count: 1 });
    for (const i of s.integrityIssues) assert.deepEqual(Object.keys(i).sort(), ['count', 'name']);
    assert.ok(!JSON.stringify(s).includes('87654321'));
  });

  test('N-3. 할부 중복 후보·무결성 문제는 건수로 같이 주고, 끌 수 있다', async () => {
    const s = await list({ from: '2026-02-01' });
    assert.equal(s.installmentDuplicates.count, 0);
    assert.deepEqual(s.installmentDuplicates.totalAmount, { value: 0, formatted: '0원' });
    assert.ok(Array.isArray(s.integrityIssues));
    const off = await list({ from: '2026-02-01', includeOtherChecks: false });
    assert.equal('installmentDuplicates' in off, false);
    assert.equal('integrityIssues' in off, false);
  });

  test('N-4. kinds 로 좁힌다', async () => {
    const s = await list({ from: '2026-02-01', kinds: ['new_merchant_large'] });
    assert.deepEqual(s.anomalies.map((a) => a.kind), ['new_merchant_large']);
  });

  test('N-5. 읽기 전용 연결에서는 «정상» 처리를 못 한다', async () => {
    const res = await mcp.client.callTool({
      name: 'ft_dismiss_anomaly', arguments: { kind: 'new_merchant_large', key: 'tx:1' },
    });
    assert.equal(res.isError, true);
  });

  test('N-6. «정상» 처리는 목록에서 빼고 mcp 로 감사 로그에 남으며, 되돌릴 수 있다', async () => {
    const target = (await list({ from: '2026-02-01' })).anomalies.find((a) => a.kind === 'new_merchant_large');
    const d = await mcpWrite.client.callTool({
      name: 'ft_dismiss_anomaly', arguments: { kind: target.kind, key: target.key, reason: '테스트 정상' },
    });
    assert.ok(!d.isError, d.content[0].text);
    assert.deepEqual(d.structuredContent, { kind: target.kind, key: target.key, dismissed: true, changed: true });

    const after1 = await list({ from: '2026-02-01' });
    assert.ok(!after1.anomalies.some((a) => a.key === target.key && a.kind === target.kind));
    assert.equal(after1.dismissedCount, 1);
    const shown = await list({ from: '2026-02-01', includeDismissed: true });
    assert.equal(shown.anomalies.find((a) => a.key === target.key && a.kind === target.kind).dismissed, true);

    const log = await api('GET', '/api/audit/log?actor=mcp');
    const rows = log.body.data;
    assert.ok(rows.some((r) => r.actor === 'mcp' && r.table_name === 'anomaly_dismissals'), JSON.stringify(log.body).slice(0, 300));

    const r = await mcpWrite.client.callTool({
      name: 'ft_dismiss_anomaly', arguments: { kind: target.kind, key: target.key, restore: true },
    });
    assert.equal(r.structuredContent.changed, true);
    const after2 = await list({ from: '2026-02-01' });
    assert.ok(after2.anomalies.some((a) => a.key === target.key && a.kind === target.kind));
  });
});

function round2(n) {
  return Math.round(n * 100) / 100;
}
