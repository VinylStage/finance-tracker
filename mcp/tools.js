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

// 집계 기준(#740). 카드 명세서 합계와 다른 이유를 LLM 이 설명할 수 있게 응답에 싣는다.
const EXPENSE_BASIS = '지출 = 수입이 아닌 카테고리의 거래 합. 결제방식이 할부·리볼빙인 거래와 부채 이자 파생 거래는 뺀다. '
  + '할부 회차 청구액은 ft_installments 의 thisMonthTotal 로 따로 본다. 그래서 카드 명세서 합계와 다를 수 있다. '
  + '수입 = 대분류가 수입인 카테고리의 거래 합.';
const BUDGET_BASIS = '사용액 = 그 달 그 카테고리 거래 전부의 합(할부 회차·부채 이자 파생 거래 포함). 대시보드 예산 막대와 같은 기준이다.';
const SEARCH_LIMIT_MAX = 100;

// period-comparison 의 period 는 «차트 단위» 다. 비교 구간은 한 단계 위다 —
// daily 는 이번 달 vs 지난달(일별 차트), monthly 는 올해 vs 작년(월별 차트).
// LLM 이 «이번 달 vs 지난달» 을 보려고 monthly 를 부르면 연간 비교를 받으므로,
// 툴은 비교 구간 이름으로 받고 여기서 바꾼다.
const COMPARE_SPANS = { week: 'weekly', month: 'daily', year: 'monthly', fiveYears: 'yearly' };

function generatedAt() {
  return new Date().toISOString();
}

function query(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    p.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  const q = p.toString();
  return q ? `?${q}` : '';
}

// 검색 필터 입력(카멜) → API 쿼리(스네이크).
function filterQuery(args = {}) {
  return {
    from: args.from,
    to: args.to,
    category_id: args.categoryIds,
    merchant: args.merchant,
    memo: args.memo,
    min_amount: args.minAmount,
    max_amount: args.maxAmount,
    payment_method_id: args.paymentMethodId,
  };
}

// 메모(memo)는 내보내지 않는다. 사람이 자유롭게 적는 칸이라 무엇이 들어 있는지 모른다.
function projectTransaction(t) {
  return {
    id: t.id,
    date: t.date,
    amount: won(t.amount),
    merchant: t.merchant,
    category: t.category_name || null,
    majorType: t.major_type || null,
    paymentMethod: t.payment_method_name || null,
    paymentStyle: t.payment_style,
    origin: t.origin || 'manual',
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

const FILTER_PROPS = {
  categoryIds: { type: 'array', items: ID, description: 'ft_list_categories 의 id 목록' },
  merchant: { type: 'string', description: '가맹점 이름 일부' },
  memo: { type: 'string', description: '메모 일부' },
  minAmount: { type: 'integer' },
  maxAmount: { type: 'integer' },
  paymentMethodId: ID,
};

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
  {
    name: 'ft_search_transactions',
    title: '거래 검색',
    description: `거래를 기간·카테고리·가맹점·금액·결제수단으로 찾는다. 최신순, 한 번에 최대 ${SEARCH_LIMIT_MAX}건. truncated 가 true 면 더 있다(offset 으로 다음 쪽). 합계가 필요하면 집계 툴을 쓴다 — 목록을 직접 더하지 않는다.`,
    inputSchema: {
      type: 'object',
      properties: {
        from: { ...YMD, description: '시작일(포함)' },
        to: { ...YMD, description: '종료일(포함)' },
        ...FILTER_PROPS,
        limit: { type: 'integer', minimum: 1, maximum: SEARCH_LIMIT_MAX },
        offset: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), SEARCH_LIMIT_MAX);
      const offset = Math.max(Number(args.offset) || 0, 0);
      const res = await client.get(`/api/transactions${query({ ...filterQuery(args), limit, offset })}`);
      const items = ((res && res.data) || []).map(projectTransaction);
      const total = (res && res.total) || 0;
      return {
        period: { from: args.from || null, to: args.to || null },
        generatedAt: generatedAt(),
        total,
        offset,
        truncated: offset + items.length < total,
        items,
      };
    },
  },
  {
    name: 'ft_monthly_totals',
    title: '월별 수입·지출',
    description: '한 해의 월별 수입·지출·건수를 서버가 합산해 돌려준다. 검색과 같은 필터를 걸 수 있다.',
    inputSchema: {
      type: 'object',
      properties: { year: { type: 'integer', minimum: 2000, maximum: 2100 }, ...FILTER_PROPS },
      required: ['year'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.get(`/api/transactions/summary/by-month${query({ ...filterQuery(args), year: args.year })}`);
      return {
        period: { from: `${args.year}-01-01`, to: `${args.year}-12-31` },
        generatedAt: generatedAt(),
        basis: EXPENSE_BASIS,
        months: ((res && res.data) || []).map((r) => ({
          month: r.month, income: won(r.income), expense: won(r.expense), count: r.count,
        })),
      };
    },
  },
  {
    name: 'ft_category_breakdown',
    title: '카테고리별 지출',
    description: '기간 안의 카테고리별 지출 합계와 비중을 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: { from: { ...YMD, description: '시작일(포함)' }, to: { ...YMD, description: '종료일(포함)' } },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.get(`/api/transactions/summary/category-breakdown${query({ from: args.from, to: args.to })}`);
      const rows = (res && res.data) || [];
      const sum = rows.reduce((a, r) => a + r.total, 0);
      return {
        period: { from: args.from, to: args.to },
        generatedAt: generatedAt(),
        basis: EXPENSE_BASIS,
        total: won(sum),
        categories: rows.map((r) => ({
          category: r.category, total: won(r.total), share: sum ? round2(r.total / sum) : 0,
        })),
      };
    },
  },
  {
    name: 'ft_compare_periods',
    title: '기간 비교',
    description: '이번 주·달·해(또는 최근 5년)와 바로 앞 같은 길이 기간의 수입·지출·순수입과 차이를 돌려준다. date 를 주면 그 날이 든 기간이 기준이다. current/previous 에 실제 비교한 구간 이름이 나온다.',
    inputSchema: {
      type: 'object',
      properties: {
        span: { type: 'string', enum: Object.keys(COMPARE_SPANS), description: 'week=이번 주 vs 지난주, month=이번 달 vs 지난달, year=올해 vs 작년, fiveYears=최근 5년 vs 그 앞 5년' },
        date: { ...YMD, description: '기준일. 없으면 오늘' },
      },
      required: ['span'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const period = COMPARE_SPANS[args.span];
      if (!period) throw new Error(`span 은 ${Object.keys(COMPARE_SPANS).join(', ')} 중 하나여야 합니다.`);
      const res = await client.get(`/api/transactions/period-comparison${query({ period, date: args.date })}`);
      const s = (res && res.summary) || {};
      return {
        span: args.span,
        anchorDate: res && res.anchorDate,
        current: res && res.currentLabel,
        previous: res && res.previousLabel,
        generatedAt: generatedAt(),
        basis: EXPENSE_BASIS,
        income: { current: won(s.currentIncome), previous: won(s.previousIncome), diff: won(s.incomeDiff), diffPercent: s.incomeDiffPercent ?? null },
        expense: { current: won(s.currentExpense), previous: won(s.previousExpense), diff: won(s.expenseDiff), diffPercent: s.expenseDiffPercent ?? null },
        net: { current: won(s.currentNet), previous: won(s.previousNet), diff: won(s.netDiff), diffPercent: s.netDiffPercent ?? null },
      };
    },
  },
  {
    name: 'ft_cashflow',
    title: '현금흐름',
    description: '최근 기간별(일 30·주 12·월 12·연 5) 수입·지출과 그 구간 안의 누적 순수입을 돌려준다. 누적값은 계좌 잔액이 아니다.',
    inputSchema: {
      type: 'object',
      properties: { granularity: { type: 'string', enum: ['daily', 'weekly', 'monthly', 'yearly'] } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/cashflow${query({ granularity: args.granularity })}`);
      return {
        granularity: (res && res.granularity) || args.granularity || 'monthly',
        generatedAt: generatedAt(),
        basis: `${EXPENSE_BASIS} cumulativeNet 은 조회 구간 첫 기간부터 더한 순수입이다.`,
        periods: ((res && res.data) || []).map((r) => ({
          period: r.period, income: won(r.income), expense: won(r.expense), cumulativeNet: won(r.balance),
        })),
      };
    },
  },
  {
    name: 'ft_budget_vs_actual',
    title: '예산 대비 지출',
    description: '한 달 동안 예산이 있는 카테고리별 예산·사용액·비율을 돌려준다. month 가 없으면 이번 달.',
    inputSchema: {
      type: 'object',
      properties: { month: { ...YM, description: 'YYYY-MM' } },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args = {}) {
      const res = await client.get(`/api/transactions/summary/budget-status${query({ month: args.month })}`);
      return {
        month: res && res.month,
        generatedAt: generatedAt(),
        basis: BUDGET_BASIS,
        categories: ((res && res.data) || []).map((r) => ({
          category: r.name,
          majorType: r.major_type,
          budget: won(r.monthly_budget),
          spent: won(r.spent),
          ratio: r.monthly_budget ? round2(r.spent / r.monthly_budget) : null,
        })),
      };
    },
  },
  {
    name: 'ft_top_merchants',
    title: '많이 쓴 가맹점',
    description: '기간 안에서 지출이 큰 가맹점을 합계·건수와 함께 돌려준다.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { ...YMD, description: '시작일(포함)' },
        to: { ...YMD, description: '종료일(포함)' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    write: false,
    async handler(client, args) {
      const res = await client.get(`/api/transactions/summary/top-merchants${query({ from: args.from, to: args.to, limit: args.limit })}`);
      return {
        period: { from: args.from, to: args.to },
        generatedAt: generatedAt(),
        basis: EXPENSE_BASIS,
        merchants: ((res && res.data) || []).map((r) => ({ merchant: r.merchant, total: won(r.total), count: r.count })),
      };
    },
  },
];

function listTools({ writeEnabled }, tools = TOOLS) {
  return tools.filter((t) => writeEnabled || !t.write);
}

module.exports = {
  TOOLS, listTools, projectCategory, projectPaymentMethod, projectDebt, projectSavings, projectInstallment,
};
