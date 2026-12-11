'use strict';

// 카드 혜택 한 줄을 사람이 읽을 요약으로 푼다(#742). 순수 함수다.
//
// `rule_json` 해석은 앱 계산(`src/services/benefitRules`)과 **같은 함수를 쓴다.**
// 요약이 해석을 따로 하면 «MCP 가 말하는 조건» 과 «앱이 실제로 계산하는 조건» 이
// 언젠가 갈라진다. 그 모듈은 DB 를 열지 않는 순수 모듈이라 ADR 0011 의 경계
// (브리지는 DB 를 열지 않는다) 안에 있다.
//
// 한도는 두 층이다. 앱 계산 순서 그대로 적는다.
//   1층 항목 한도     rule_json.caps[] (+ 선언에 month 창이 없으면 옛 monthly_cap 컬럼)
//   2층 카드 통합 한도 실적 구간의 monthly_cap (없으면 옛 monthly_cap 컬럼)
// unified_cap_exempt 인 줄은 2층을 건너뛴다.

const { ruleOf, capsOf, datesOf, overseasOf } = require('../src/services/benefitRules');
const { won } = require('./format');

const WINDOW_LABEL = { transaction: '건당', day: '하루', month: '한 달' };

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function text(n) {
  return won(n).formatted;
}

function itemCapsOf(benefit) {
  const caps = capsOf(benefit);
  const legacy = numOrNull(benefit.monthly_cap);
  if (legacy !== null && !caps.some((c) => c.window === 'month')) {
    caps.push({ window: 'month', amount: Math.floor(legacy), legacyColumn: true });
  }
  return caps;
}

function capLabel(c) {
  const parts = [];
  if (c.amount !== undefined) parts.push(`${text(c.amount)}까지`);
  if (c.count !== undefined) parts.push(`${c.count}회까지`);
  return `${WINDOW_LABEL[c.window]} ${parts.join(' · ')}`;
}

// 카드 통합 한도. 구간에 걸린 줄은 그 구간의 한도만, 아니면 이번 달 구간에 따라
// 달라지므로 구간별로 모두 싣는다.
function cardCapsOf(benefit, tiers) {
  if (benefit.unified_cap_exempt) return [];
  const legacy = numOrNull(benefit.monthly_cap);
  const tierId = benefit.card_threshold_tier_id ?? null;
  const relevant = tierId === null ? tiers : tiers.filter((t) => t.id === tierId);
  if (relevant.length === 0) {
    return legacy === null ? [] : [{ tier: null, minSpend: null, amount: legacy }];
  }
  return relevant
    .map((t) => ({
      tier: t.label ?? null,
      minSpend: numOrNull(t.min_spend),
      amount: numOrNull(t.monthly_cap) ?? legacy,
    }))
    .filter((c) => c.amount !== null);
}

function tierName(t) {
  if (!t) return null;
  return t.label || `전월 ${text(t.min_spend)} 이상`;
}

/**
 * @param {object} benefit `/api/card-benefits` 의 행 하나
 * @param {Array} [tiers] `/api/card-strategy/tiers/:id` 의 행들
 */
function summarizeBenefit(benefit, tiers = []) {
  const b = benefit || {};
  const tierList = Array.isArray(tiers) ? tiers : [];
  const rule = ruleOf(b);
  const kind = rule.kind;

  const target = {
    category: b.category_name || null,
    merchantPattern: b.merchant_pattern || null,
  };
  const linkedTier = (b.card_threshold_tier_id ?? null) === null
    ? null
    : tierList.find((t) => t.id === b.card_threshold_tier_id) || null;

  const conditions = {
    minAmount: numOrNull(b.min_amount) ? won(b.min_amount) : null,
    maxAmountExclusive: numOrNull(b.max_amount) === null ? null : won(b.max_amount),
    paymentStyle: b.payment_style || null,
    overseas: overseasOf(b),
    dates: datesOf(b),
    thresholdTier: linkedTier ? tierName(linkedTier) : null,
    thresholdExempt: Boolean(b.threshold_exempt),
  };

  const itemCaps = itemCapsOf(b);
  const cardCaps = cardCapsOf(b, tierList);

  let rate = null;
  let flatTiers = null;
  let valueText;
  if (kind === 'rate') {
    rate = Number(rule.rate ?? b.rate) || 0;
    valueText = `${b.benefit_type || '혜택'} ${rate}%`;
  } else if (kind === 'flat_monthly') {
    flatTiers = (Array.isArray(rule.tiers) ? rule.tiers : [])
      .map((t) => ({ minSpend: won(t.min_spend), amount: won(t.amount), label: t.label || null }))
      .sort((x, y) => x.minSpend.value - y.minSpend.value);
    valueText = `월 정액 ${b.benefit_type || '혜택'}: `
      + flatTiers.map((t) => `전월 ${t.minSpend.formatted} 이상이면 ${t.amount.formatted}`).join(', ')
      + ' (결제 건별이 아니라 그 달 통째로 한 번)';
  } else {
    valueText = `앱이 모르는 혜택 유형(${kind}) — 앱 계산에서 0원으로 잡힌다`;
  }

  const who = [];
  if (target.category) who.push(`'${target.category}' 분류`);
  if (target.merchantPattern) who.push(`가맹점 이름에 '${target.merchantPattern}' 포함`);
  const whoText = who.length ? who.join(' + ') : '모든 결제';

  const cond = [];
  if (conditions.minAmount) cond.push(`결제액 ${conditions.minAmount.formatted} 이상`);
  if (conditions.maxAmountExclusive) cond.push(`결제액 ${conditions.maxAmountExclusive.formatted} 미만`);
  if (conditions.paymentStyle) cond.push(`${conditions.paymentStyle}만`);
  if (conditions.overseas === true) cond.push('해외결제만');
  if (conditions.overseas === false) cond.push('국내결제만');
  if (conditions.dates.length) cond.push(`${conditions.dates.join(', ')}(월-일)에만`);
  if (conditions.thresholdTier) cond.push(`이번 달 실적 구간이 '${conditions.thresholdTier}' 일 때만`);

  const sentences = [`${whoText}: ${valueText}${cond.length ? ` (${cond.join(' · ')})` : ''}.`];
  sentences.push(itemCaps.length ? `항목 한도: ${itemCaps.map(capLabel).join(', ')}.` : '항목 한도 없음.');
  if (b.unified_cap_exempt) {
    sentences.push('카드 월 통합 한도 밖(별도)이다.');
  } else if (cardCaps.length) {
    sentences.push(`카드 월 통합 한도: ${cardCaps.map((c) => `${c.tier ? `'${c.tier}' 구간 ` : ''}${text(c.amount)}`).join(', ')} — 항목 한도로 자른 뒤 다시 자른다.`);
  } else {
    sentences.push('카드 월 통합 한도 없음.');
  }
  sentences.push(conditions.thresholdExempt ? '전월실적과 무관하게 준다.' : '전월실적을 채운 달에만 준다.');

  return {
    id: b.id,
    benefitType: b.benefit_type || null,
    kind,
    target,
    rate,
    flatTiers,
    conditions,
    itemCaps: itemCaps.map((c) => ({
      window: c.window,
      amount: c.amount === undefined ? null : won(c.amount),
      count: c.count === undefined ? null : c.count,
    })),
    cardMonthlyCap: cardCaps.map((c) => ({
      tier: c.tier,
      minSpend: c.minSpend === null ? null : won(c.minSpend),
      amount: won(c.amount),
    })),
    unifiedCapExempt: Boolean(b.unified_cap_exempt),
    summary: sentences.join(' '),
  };
}

module.exports = { summarizeBenefit, itemCapsOf, cardCapsOf };
