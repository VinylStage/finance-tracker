'use strict';

// MCP Prompts(#745). 자주 쓰는 분석 흐름을 «어떤 툴을 어떤 순서로» 로 적어 둔다.
//
// 프롬프트는 데이터를 읽지 않는다. 툴 호출 순서와 답하는 규칙만 준다 — 숫자는
// 전부 툴 응답에서 나와야 한다.

const COMMON_RULES = [
  '숫자는 툴 응답에 있는 값만 쓴다. 목록을 직접 더하지 않는다.',
  '기간은 ft_resolve_period 로 정한다. 네가 아는 오늘 날짜로 계산하지 않는다.',
  '추정값(estimated, assumptions)은 추정이라고 밝힌다.',
  '응답의 basis 가 다르면(예산 사용액 vs 지출 합계) 그 차이를 말한다.',
].map((r) => `- ${r}`).join('\n');

function message(text) {
  return { role: 'user', content: { type: 'text', text } };
}

const PROMPTS = [
  {
    name: 'monthly_review',
    title: '월간 리뷰',
    description: '한 달의 수입·지출·예산 대비·전월 대비·상위 가맹점·할부를 순서대로 조회해 요약한다.',
    arguments: [{ name: 'month', description: '예: 지난달, 2026-11. 없으면 지난달', required: false }],
    build(args = {}) {
      const month = args.month || '지난달';
      return [message(`가계부 월간 리뷰를 해 줘. 대상: «${month}».

순서
1. ft_resolve_period { text: "${month}" } 로 기간을 정한다. resolved=false 면 나에게 다시 묻는다.
2. ft_spending_query { from, to, groupBy: "category" } 로 분류별 지출 합계를 본다.
3. ft_compare_periods { span: "month", date: <기간의 마지막 날> } 로 전월 대비 수입·지출·순수입을 본다.
4. ft_budget_vs_actual { month: <YYYY-MM> } 로 예산 대비 사용액을 본다.
5. ft_top_merchants { from, to, limit: 10 } 로 많이 쓴 가맹점을 본다.
6. ft_installments 로 할부 청구 합계를 본다(지출 합계에는 할부 회차가 빠져 있다).

요약 형식: 한 줄 결론 → 수입·지출·순수입과 전월 대비 → 예산을 넘은 분류 → 많이 쓴 가맹점 → 할부.

규칙
${COMMON_RULES}`)];
    },
  },
  {
    name: 'budget_check',
    title: '예산 점검',
    description: '예산의 80%·100%를 넘은 카테고리를 찾고, 넘은 곳은 어디에 썼는지 본다.',
    arguments: [{ name: 'month', description: '예: 이번 달, 2026-11. 없으면 이번 달', required: false }],
    build(args = {}) {
      const month = args.month || '이번 달';
      return [message(`예산 점검을 해 줘. 대상: «${month}».

순서
1. ft_resolve_period { text: "${month}" } 로 달을 정한다.
2. ft_budget_status { month: <YYYY-MM> } 를 부른다. 판정(level)은 앱이 준 값을 그대로 쓴다. 비율로 다시 판정하지 않는다.
3. level 이 over 인 분류(초과)와 caution 인 분류(주의)를 나눈다. 지금은 normal 이어도 projection.committedLevel(정해진 지출 포함)이나 projectedLevel(월말 추정)이 caution·over 면 따로 «넘을 수 있음» 으로 묶는다.
4. 초과 분류마다 ft_spending_query { categoryIds: [categoryId], from, to, groupBy: "merchant" } 로 어디에 썼는지 본다.
5. 이번 달이면 남은 날 수와 dailyAllowanceLeft(하루 쓸 수 있는 돈)를 말한다. 월말 추정은 정해진 지출과 추세를 나눠 말한다.

예산이 없는 분류는 점검 대상이 아니다. 할부 회차는 «할부회차금» 분류에만 잡힌다. 그 분류에 예산이 없으면 할부는 점검에 안 나온다(assumptions 참고).

규칙
${COMMON_RULES}`)];
    },
  },
  {
    name: 'card_month_plan',
    title: '이번 달 카드 계획',
    description: '카드별 전월실적 잔여와 혜택을 보고 이번 달 남은 결제를 어느 카드로 할지 정리한다.',
    arguments: [],
    build() {
      return [message(`이번 달 카드 사용 계획을 정리해 줘.

순서
1. ft_card_thresholds 로 카드별 실적 현황을 본다. 실적 기간은 전월 1일~말일이고, 이번 달 결제는 다음 달 혜택 자격을 정한다.
2. ft_card_thresholds { asOf: <다음 달 1일> } 를 한 번 더 부르면 이번 달 사용액이 다음 달 조건에 얼마나 찼는지(remainingToMeet) 나온다. 활성 카드(isActive=true)만 본다.
3. 혜택이 큰 카드는 ft_card_benefits 로 어떤 결제에 붙는지 본다.
4. 자주 쓰는 결제 하나를 골라 ft_estimate_card_benefit 로 카드별 추정을 본다.

recommendation 이 null 이면(카드 1장, 동률, 혜택 0) 어느 카드가 낫다고 말하지 않는다. 실적을 채우려고 필요 없는 소비를 권하지 않는다.

규칙
${COMMON_RULES}`)];
    },
  },
];

function getPrompt(name, args) {
  const p = PROMPTS.find((x) => x.name === name);
  if (!p) return null;
  return { description: p.description, messages: p.build(args || {}) };
}

module.exports = { PROMPTS, getPrompt };
