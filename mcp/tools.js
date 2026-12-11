'use strict';
const { won } = require('./format');

// 툴 정의(ADR 0011).
//
// - 응답은 툴마다 필드를 골라 만든다. API 응답을 그대로 넘기지 않는다.
//   승인번호(approval_number) 같은 필드가 신뢰 경계 밖으로 새지 않게 하려는 것이다.
// - write: true 인 툴은 FT_MCP_WRITE=1 일 때만 목록에 오른다. 이 이슈에는 아직
//   쓰기 툴이 없지만, 게이트는 지금 만들어 둔다.
// - 계산만 하는 POST(할부 청구 미리보기)는 쓰기가 아니다. DB 를 바꾸지 않으므로
//   write: false 로 두고 플래그 없이 허용한다(#743).

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function projectCategory(c) {
  return {
    id: c.id,
    name: c.name,
    majorType: c.major_type,
    monthlyBudget: won(c.monthly_budget),
    isActive: c.is_active === 1,
  };
}

function projectCardProduct(p) {
  return { id: p.id, issuer: p.issuer, productName: p.product_name };
}

function projectPaymentMethod(m, products) {
  return {
    id: m.id,
    name: m.name,
    type: m.type,
    cardProducts: products.filter((p) => p.payment_method_id === m.id).map(projectCardProduct),
  };
}

function projectBasis(b) {
  if (!b) return null;
  return {
    policyType: b.policy_type,
    annualRate: b.annual_rate,
    freeFromSequence: b.free_from_sequence,
    source: b.source,
    reason: b.reason,
  };
}

function projectInstallment(r) {
  return {
    id: r.id,
    merchant: r.merchant,
    purchaseDate: r.purchase_date,
    paymentMethod: r.payment_method_name || null,
    status: r.status,
    totalAmount: won(r.total_amount),
    months: r.months,
    billedMonths: r.billed_months,
    remainingMonths: r.remaining_months,
    monthlyAmount: won(r.monthly_amount),
    feePerMonth: won(r.fee_per_month),
    startBillingMonth: r.start_billing_month,
    billingEndsOn: r.billing_ends_on,
    paidOffOn: r.paid_off_on || null,
    basis: projectBasis(r.basis),
  };
}

function projectRevolving(r) {
  return {
    month: r.month,
    paymentMethod: r.payment_method_name || null,
    carriedBalance: won(r.carried_balance),
    newCharge: won(r.new_charge),
    paidAmount: won(r.paid_amount),
    interest: won(r.interest),
    nextCarriedBalance: won(r.next_carried_balance),
  };
}

// 메모(memo)는 내보내지 않는다. 계좌번호 같은 것을 적어 두는 칸이라 신뢰 경계 밖으로 내지 않는다.
function projectDebt(d) {
  const line = d.credit_line;
  return {
    id: d.id,
    name: d.name,
    type: d.type,
    loanType: d.loan_type,
    balance: won(d.balance),
    annualRate: d.annual_rate,
    monthlyInterestApprox: won(d.monthly_interest),
    interestDay: d.interest_day ?? null,
    creditLine: line ? {
      limit: won(line.credit_limit),
      used: won(line.used),
      available: won(line.available),
      overLimit: line.over_limit,
    } : null,
  };
}

function projectSavings(s) {
  return {
    id: s.id,
    name: s.name,
    status: s.status,
    monthlyContribution: won(s.monthly_contribution),
    startDate: s.start_date,
    maturityDate: s.maturity_date || null,
    expectedPayout: s.expected_payout === null || s.expected_payout === undefined ? null : won(s.expected_payout),
    category: s.category_name || null,
  };
}

const YMD = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const YM = { type: 'string', pattern: '^\\d{4}-\\d{2}$' };
const ID = { type: 'integer', minimum: 1 };

const TOOLS = [
  {
    name: 'ft_status',
    title: '가계부 앱 상태',
    description: '가계부 앱이 켜져 있는지, 쓰기가 열려 있는지, 서버 시각과 거래가 있는 연도를 알려 준다. 오늘(today) 이후 연도의 거래는 앞으로 청구될 할부 회차다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    write: false,
    async handler(client, _args, ctx) {
      const health = await client.get('/api/health');
      const years = await client.get('/api/transactions/years');
      const list = (years && years.data) || [];
      return {
        serverUp: Boolean(health && health.ok),
        asOf: health && health.ts,
        // 할부 회차는 미래 날짜 거래로 저장된다. dataYears.to 가 올해보다 크면 그 뒤는 예정분이다.
        // asOf 는 UTC 라 한국 시각 0~9시에 날짜가 하루 밀린다. 같은 기기의 로컬 날짜를 쓴다.
        today: new Date().toLocaleDateString('sv-SE'),
        writeEnabled: ctx.writeEnabled,
        dataYears: { from: list.length ? list[list.length - 1] : null, to: list.length ? list[0] : null },
      };
    },
  },
  {
    name: 'ft_list_categories',
    title: '카테고리 목록',
    description: '가계부 카테고리(대분류·이름·월 예산)를 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: { includeInactive: { type: 'boolean', description: '꺼 둔 카테고리도 포함' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const q = args && args.includeInactive ? '?include_inactive=1' : '';
      const rows = await client.get(`/api/categories${q}`);
      return { categories: (rows || []).map(projectCategory) };
    },
  },
  {
    name: 'ft_list_payment_methods',
    title: '결제수단 목록',
    description: '결제수단(카드·계좌 등)과 각 카드에 연결된 카드 상품(카드사·상품명)을 돌려준다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    write: false,
    async handler(client) {
      const methods = await client.get('/api/payment-methods');
      const products = await client.get('/api/card-products');
      const list = (products && products.data) || [];
      return { paymentMethods: (methods || []).map((m) => projectPaymentMethod(m, list)) };
    },
  },
  {
    name: 'ft_installments',
    title: '할부 목록',
    description: '카드 할부마다 남은 회차·월 청구액·수수료와 이번 달 청구될 할부 합계를 돌려준다. 진행/완료는 저장값이 아니라 오늘 날짜로 계산한 값이며, 조회는 데이터를 바꾸지 않는다.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['진행중', '완료'], description: '이 상태만' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const q = args && args.status ? `?status=${encodeURIComponent(args.status)}` : '';
      const res = await client.get(`/api/installments${q}`);
      return {
        thisMonthTotal: won(res && res.this_month_total),
        installments: ((res && res.data) || []).map(projectInstallment),
      };
    },
  },
  {
    name: 'ft_installment_billing_estimate',
    title: '할부 청구 미리보기',
    description: '저장하지 않은 할부의 회차별 청구액(원금·수수료)을 계산한다. 결제수단을 주면 그 카드의 할부 정책을 쓰고, 없으면 수수료 없이 나눈다. 데이터를 바꾸지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        totalAmount: { type: 'integer', minimum: 1, description: '할부 총액(원)' },
        months: { type: 'integer', minimum: 2, maximum: 120 },
        startBillingMonth: { ...YM, description: '첫 청구월 YYYY-MM' },
        paymentMethodId: { ...ID, description: 'ft_list_payment_methods 의 id' },
        purchaseDate: { ...YMD, description: '구매일. 정책을 고르는 기준. 없으면 오늘' },
        categoryId: ID,
      },
      required: ['totalAmount', 'months', 'startBillingMonth'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.post('/api/installments/billing-estimate', {
        total_amount: args.totalAmount,
        months: args.months,
        start_billing_month: args.startBillingMonth,
        payment_method_id: args.paymentMethodId,
        purchase_date: args.purchaseDate,
        category_id: args.categoryId,
      });
      const d = (res && res.data) || {};
      return {
        rows: (d.rows || []).map((r) => ({
          sequence: r.sequence,
          billingMonth: r.billing_month,
          principal: won(r.principal),
          interest: won(r.interest),
          total: won(r.total),
          remainingPrincipal: won(r.remaining_principal),
        })),
        totals: d.totals ? {
          principal: won(d.totals.principal),
          interest: won(d.totals.interest),
          total: won(d.totals.total),
        } : null,
        basis: projectBasis(d.basis),
      };
    },
  },
  {
    name: 'ft_revolving',
    title: '리볼빙 이력',
    description: '카드 리볼빙(일부결제금액이월)의 월별 이월 잔액·청구·결제·수수료와 현재 이월 잔액을 돌려준다. 수수료는 사용자가 청구서를 보고 적은 값이다.',
    inputSchema: {
      type: 'object',
      properties: {
        paymentMethodId: ID,
        from: { ...YM, description: '이 달부터 YYYY-MM' },
        to: { ...YM, description: '이 달까지 YYYY-MM' },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const p = new URLSearchParams();
      if (args && args.paymentMethodId) p.set('payment_method_id', String(args.paymentMethodId));
      if (args && args.from) p.set('from', args.from);
      if (args && args.to) p.set('to', args.to);
      const q = p.toString() ? `?${p}` : '';
      const res = await client.get(`/api/revolving${q}`);
      return {
        currentCarriedBalance: won(res && res.current_carried_balance),
        history: ((res && res.data) || []).map(projectRevolving),
        assumption: '다음 달 이월 = 이월 + 새 청구 - 결제 + 수수료. 수수료가 이월 잔액에 얹힌다는 가정이다.',
      };
    },
  },
  {
    name: 'ft_debts',
    title: '부채 목록',
    description: '대출·마이너스통장 등 부채의 잔액·금리·한도 여유와 합계를 돌려준다. 월 이자는 잔액×연이율/12 어림값이다. 마이너스통장의 기간별 이자는 ft_debt_interest_projection 을 쓴다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    write: false,
    async handler(client) {
      const res = await client.get('/api/debts');
      return {
        totalBalance: won(res && res.total_balance),
        totalMonthlyInterestApprox: won(res && res.total_monthly_interest),
        debts: ((res && res.data) || []).map(projectDebt),
      };
    },
  },
  {
    name: 'ft_debt_interest_projection',
    title: '마이너스통장 이자 예측',
    description: '마이너스통장 하나에 [from, to) 기간 동안 붙을 이자를 이자 결제일별로 계산한다. 기록된 금리 이력을 쓰고, 그 뒤는 마지막 금리가 유지된다고 가정한다. 일반 대출은 지원하지 않는다.',
    inputSchema: {
      type: 'object',
      properties: {
        debtId: { ...ID, description: 'ft_debts 의 id' },
        from: { ...YMD, description: '시작일(포함)' },
        to: { ...YMD, description: '종료일(제외)' },
      },
      required: ['debtId', 'from', 'to'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const p = new URLSearchParams({ from: args.from, to: args.to });
      const res = await client.get(`/api/debts/${Number(args.debtId)}/interest-projection?${p}`);
      const d = (res && res.data) || {};
      return {
        totalInterest: won(d.total_interest),
        accruedSinceLastPosting: won(d.accrued_since_last_posting),
        capitalized: won(d.capitalized),
        finalBalance: won(d.final_balance),
        postings: (d.postings || []).map((x) => ({
          date: x.date,
          interest: won(x.interest),
          balanceBefore: won(x.balance_before),
          balanceAfter: won(x.balance_after),
          overLimit: x.over_limit,
        })),
        assumptions: [
          '기록된 금리 이력 이후는 마지막 금리가 그대로 유지된다고 가정한다(변동금리의 미래값은 모른다).',
          '잔액은 기록된 잔액 이력을 따르고, 그 뒤 새 인출·상환은 없다고 가정한다.',
          '추정값이다. 실제 청구 이자는 은행 명세서가 기준이다.',
        ],
      };
    },
  },
  {
    name: 'ft_savings',
    title: '적금·저축 상품',
    description: '적금·저축 상품의 월 납입액·시작일·만기일·예상 수령액·상태를 돌려준다.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    write: false,
    async handler(client) {
      const res = await client.get('/api/savings');
      return { savings: ((res && res.data) || []).map(projectSavings) };
    },
  },
];

function listTools({ writeEnabled }, tools = TOOLS) {
  return tools.filter((t) => writeEnabled || !t.write);
}

module.exports = {
  TOOLS, listTools, projectCategory, projectPaymentMethod, projectDebt, projectSavings, projectInstallment,
};
