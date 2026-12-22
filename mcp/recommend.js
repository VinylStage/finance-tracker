'use strict';

// 대화형 카드 추천(#747)의 순수 함수들. 자유 텍스트를 앱의 분류·가맹점에 맞추고,
// 카드마다 «왜 이 금액인지 / 왜 0원인지» 를 문장으로 만든다.
//
// **카드사는 결제를 가맹점 업종으로 분류한다.** «온라인몰 장보기» 의 «장보기» 는 사용자의
// 의도이고, 카드 혜택은 그 온라인몰이라는 가맹점으로 갈린다. 그래서 그 가맹점의 지난 거래
// 분류를 말의 분류보다 앞에 둔다. 둘이 다르면 확신을 낮추고 대안 분류 결과를 같이 준다.

const { scoreCategories, scoreMerchants, CATEGORY_ALIASES, norm } = require('./resolve');

const CONFIDENCE = { HIGH: '높음', MID: '중', LOW: '낮음', NONE: '없음' };

// 결제 질문에 붙는 말. 가맹점·분류 후보에서 뺀다.
const STOPWORDS = new Set([
  '결제', '카드', '어느', '어떤', '뭐', '뭘', '무슨', '살', '사려고', '살건데', '건데', '할건데',
  '할', '때', '좋아', '나아', '나은', '좋은', '추천', '하려고', '하면', '할때', '쓸', '쓸건데',
  '원', '만원', '천원', '일시불', '할부', '개월', '정도', '쯤', '이번', '오늘', '내일',
]);

// 끝에 붙는 조사. 뗀 것과 안 뗀 것을 둘 다 후보로 본다(«카카오페이» 를 망가뜨리지 않게).
const PARTICLES = ['에서', '으로', '에게', '로', '에', '을', '를', '은', '는', '서'];

// 해외결제로 볼 말. 안 주면 국내로 계산하는 앱 기준(#710)을 말로 뒤집는 것이라
// 어느 말 때문에 해외로 봤는지 응답에 싣는다.
// 금액·기간 말만 뺀다. 숫자가 든 가맹점 이름(편의점·쇼핑몰 브랜드 등)은 남겨야 한다.
const AMOUNT_RE = /^[\d,.]+(만|천|백)?(원)?$|^\d+(개월|달|회|일|%|퍼센트)$/;

const OVERSEAS_WORDS = [
  '해외', '직구', '해외결제', '해외직구', '아마존', 'amazon', '알리', '알리익스프레스', 'aliexpress',
  '테무', 'temu', '아이허브', 'iherb', '이베이', 'ebay', '달러', 'usd', '유로', 'eur', '엔화', 'jpy',
];

// 해외 단서일 뿐 가맹점 이름이 아닌 말. 가맹점 후보에서 뺀다(«아마존» 같은 이름은 남긴다).
const OVERSEAS_CLUES = new Set(['해외', '직구', '해외결제', '해외직구', '달러', 'usd', '유로', 'eur', '엔화', 'jpy']);

function purchaseTokens(text) {
  const raw = String(text || '')
    .split(/[\s,.!?·/()]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const out = [];
  const seen = new Set();
  const add = (t) => {
    const n = norm(t);
    // 금액·개월 수는 따로 받는다.
    if (!n || STOPWORDS.has(n) || seen.has(n) || AMOUNT_RE.test(n)) return;
    seen.add(n);
    out.push(t);
  };
  for (const t of raw) {
    const p = PARTICLES.find((x) => t.length > x.length + 1 && t.endsWith(x));
    const stripped = p ? t.slice(0, -p.length) : null;
    // «20만원에» 처럼 조사가 붙은 금액도 뺀다.
    // «할부로» «카드로» 처럼 조사가 붙은 질문 말도 뺀다.
    if (stripped && (AMOUNT_RE.test(norm(stripped)) || STOPWORDS.has(norm(stripped)))) continue;
    add(t);
    if (stripped) add(stripped);
  }
  return out;
}

function detectOverseas(text) {
  const n = norm(text);
  if (!n) return null;
  return OVERSEAS_WORDS.find((w) => n.includes(norm(w))) || null;
}

function isCategoryWord(token, categories) {
  const n = norm(token);
  if (CATEGORY_ALIASES.some((g) => g.some((a) => norm(a) === n))) return true;
  return categories.some((c) => norm(c.name) === n);
}

/**
 * 말 조각마다 저장된 가맹점을 찾아 가장 잘 맞는 것을 고른다.
 * @returns {{token: string|null, stored: string|null, score: number, candidates: Array, ambiguous: boolean}}
 *   stored 는 저장된 가맹점 이름(혜택 규칙 맞추기에 쓴다). 못 찾으면 null 이고 token 을 쓴다.
 */
function pickMerchant(tokens, merchants, categories = []) {
  const pool = tokens.filter((t) => !isCategoryWord(t, categories) && !OVERSEAS_CLUES.has(norm(t)));
  let best = null;
  for (const t of pool) {
    const r = scoreMerchants(t, merchants, 5);
    const top = r.candidates[0];
    const score = top ? top.score : 0;
    if (!best || score > best.score || (score === best.score && norm(t).length > norm(best.token).length)) {
      best = { token: t, score, candidates: r.candidates, terms: r.terms };
    }
  }
  if (!best) return { token: null, stored: null, score: 0, candidates: [], ambiguous: true };
  // 글자 순서만 맞은 것(0.5)은 저장된 이름으로 바꾸지 않는다. 엉뚱한 가맹점의 혜택이 붙는다.
  const strong = best.candidates.filter((c) => c.score >= 0.8);
  const stored = strong.length ? strong[0].merchant : null;
  const ambiguous = strong.length > 1 && strong[0].score === strong[1].score
    && norm(strong[0].merchant) !== norm(strong[1].merchant);
  return { token: best.token, stored, score: best.score, candidates: best.candidates, ambiguous };
}

// 말 조각마다 분류 점수를 내고 분류별로 가장 높은 점수를 남긴다.
function scoreCategoryTokens(tokens, categories) {
  const byId = new Map();
  for (const t of tokens) {
    for (const c of scoreCategories(t, categories).candidates) {
      const prev = byId.get(c.id);
      if (!prev || prev.score < c.score) byId.set(c.id, { ...c, word: t });
    }
  }
  const candidates = [...byId.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const [first, second] = candidates;
  const ambiguous = !first || first.score < 0.7 || Boolean(second && first.score - second.score < 0.1);
  return { candidates, ambiguous };
}

/**
 * 추천에 쓸 분류 하나와 확신, 대안 분류를 정한다.
 * @param {object} p
 * @param {number|null} p.givenId 사용자가 고른 분류
 * @param {{categoryId: number|null, confidence: string}} p.history 가맹점의 지난 거래 분류(suggest/category)
 * @param {{candidates: Array, ambiguous: boolean}} p.words 말의 분류 후보
 * @param {Array<{id, name}>} p.categories
 */
function decideCategory({ givenId = null, history = null, words = { candidates: [], ambiguous: true }, categories = [] }) {
  const nameOf = (id) => (categories.find((c) => c.id === id) || {}).name || null;
  const pack = (categoryId, how, confidence, alternativeIds = []) => ({
    categoryId,
    category: categoryId === null ? null : nameOf(categoryId),
    how,
    confidence,
    alternativeIds: [...new Set(alternativeIds)].filter((id) => id !== categoryId && id !== null).slice(0, 2),
  });

  if (givenId !== null && givenId !== undefined) return pack(givenId, 'given', CONFIDENCE.HIGH);

  const wordTop = words.candidates[0] || null;
  const wordStrong = wordTop && !words.ambiguous ? wordTop : null;
  const histId = history && history.categoryId !== null && history.categoryId !== undefined ? history.categoryId : null;

  if (histId !== null) {
    const exact = history.confidence === '완전일치';
    const how = exact ? 'merchant-history(exact)' : 'merchant-history(partial)';
    // 말이 같은 분류를 가리키면 확신을 올리고, 다른 분류를 뚜렷하게 가리키면 내린다.
    if (wordStrong && wordStrong.id !== histId) return pack(histId, how, CONFIDENCE.LOW, [wordStrong.id]);
    if (wordStrong && wordStrong.id === histId) return pack(histId, how, CONFIDENCE.HIGH);
    return pack(histId, how, exact ? CONFIDENCE.MID : CONFIDENCE.LOW,
      exact ? [] : words.candidates.map((c) => c.id));
  }
  if (wordStrong) return pack(wordStrong.id, `words(${wordStrong.word})`, CONFIDENCE.MID);
  if (wordTop) {
    return pack(wordTop.id, `words(${wordTop.word})`, CONFIDENCE.LOW, words.candidates.slice(1).map((c) => c.id));
  }
  return pack(null, 'none', CONFIDENCE.NONE);
}

const fmt = (n) => `${Math.round(Number(n) || 0).toLocaleString('ko-KR')}원`;

const SKIP_TEXT = {
  'below-min-amount': '최소 결제액에 못 미친다',
  'above-max-amount': '결제액이 혜택 상한 구간을 넘는다',
  'payment-style-mismatch': '결제방식(일시불·할부) 조건이 안 맞는다',
  'overseas-only': '해외결제 전용 혜택이다',
  'domestic-only': '국내 전용 혜택이라 해외결제에는 없다',
  'date-mismatch': '오늘은 혜택 날짜·요일이 아니다',
  'date-unknown': '날짜 조건을 확인하지 못했다',
};

const CAP_TEXT = {
  'card-monthly': '이번 달 카드 통합 한도',
  'item-month': '이 혜택의 월 한도',
  'item-day': '이 혜택의 일 한도',
  'item-transaction': '이 혜택의 건당 한도',
};

function thresholdText(th, benefitMonth) {
  if (!th) return '전월실적 정보를 찾지 못했다';
  const basis = th.period ? `${th.period.from.slice(0, 7)} 달력월 기준` : '전월 달력월 기준';
  if (th.required === null || th.required === undefined) {
    // 기준액 없이 구간만 있는 카드. 맨 아래 구간이 «미달» 이면 met=false 다.
    if (th.met === false) {
      const next = th.nextTier ? `, «${th.nextTier.label || '다음 구간'}» 까지 ${fmt(th.toNextTier)}` : '';
      return `전월실적 미달 구간(${basis}: ${fmt(th.spend)}${next})`;
    }
    if (th.tier) return `전월실적 구간 «${th.tier.label || '구간'}»(${basis}, ${benefitMonth} 혜택)`;
    return '전월실적 조건이 없다';
  }
  if (th.met) return `전월실적 충족(${basis}, ${benefitMonth} 혜택)`;
  return `전월실적 미달(${basis}: ${fmt(th.spend)} / 조건 ${fmt(th.required)}, ${fmt(th.shortfall)} 부족)`;
}

/**
 * 카드 한 장의 결과를 문장으로 푼다.
 * @param {object} row /api/card-strategy/estimate 의 한 줄
 * @param {object|null} th 그 카드의 전월실적(/thresholds 한 줄을 단순화한 것)
 * @param {Map<number, string>} ruleText 혜택 id → 문장
 */
function explainCard(row, th, ruleText = new Map(), benefitMonth = '') {
  const caveats = [];
  const applied = row.applied ? ruleText.get(row.applied.id) || `혜택 #${row.applied.id}` : null;
  let reason = null;
  if (row.benefit > 0) {
    if (row.capped) caveats.push(`${CAP_TEXT[row.cappedBy] || '한도'}에 걸려 일부만 받는다`);
  } else if (row.applied && row.thresholdUnmet) {
    reason = '전월실적 미달이라 이번 달에는 이 혜택이 없다';
  } else if (row.applied && row.capped) {
    reason = `${CAP_TEXT[row.cappedBy] || '한도'}를 이미 다 썼다`;
  } else if (row.applied) {
    reason = '규칙상 이 결제의 혜택이 0원이다(정액 구간형 등)';
  } else {
    const reasons = [...new Set((row.skipped || []).map((s) => SKIP_TEXT[s.reason]).filter(Boolean))];
    reason = reasons.length ? reasons.join(', ') : '이 분류·가맹점에 맞는 혜택 규칙이 없다';
  }
  if (row.unappliedCapWindows && row.unappliedCapWindows.length) caveats.push('누적을 몰라 적용 못 한 한도가 있다 — 실제는 더 작을 수 있다');
  if (row.undatedSkipped) caveats.push('날짜 조건이 붙은 혜택 일부를 넣지 못했다');
  return {
    appliedRule: applied,
    thresholdStatus: thresholdText(th, benefitMonth),
    reason,
    caveats,
  };
}

/**
 * 이번 달 실적(다음 달 혜택 기준)이 이 결제로 채워지거나 구간이 오르는 카드.
 * 추천이 아니라 정보다 — 다음 달 혜택은 더 불확실하다.
 */
function alsoConsiderOf(nextRows, amount, nextMonthLabel) {
  const out = [];
  for (const r of nextRows) {
    if (r.isActive === false) continue;
    const card = `${r.issuer} ${r.productName}`;
    const need = Number(r.shortfall) || 0;
    if (!r.met && r.threshold && need > 0 && need <= amount) {
      out.push({
        cardProductId: r.cardProductId,
        card,
        kind: 'meets-threshold',
        text: `이 결제로 ${card} 의 이번 달 실적이 채워진다(남은 ${fmt(need)}). ${nextMonthLabel} 혜택 조건이다.`,
      });
    } else if (!r.met && !r.threshold && r.nextTier && Number(r.toNextTier) > 0 && Number(r.toNextTier) <= amount) {
      out.push({
        cardProductId: r.cardProductId,
        card,
        kind: 'meets-tier',
        text: `이 결제로 ${card} 의 이번 달 실적이 미달 구간을 벗어나 «${r.nextTier.label || '다음 구간'}» 이 된다(남은 ${fmt(r.toNextTier)}). ${nextMonthLabel} 혜택 기준이다.`,
      });
    } else if (r.met && r.nextTier && Number(r.toNextTier) > 0 && Number(r.toNextTier) <= amount) {
      out.push({
        cardProductId: r.cardProductId,
        card,
        kind: 'next-tier',
        text: `이 결제로 ${card} 의 실적 구간이 «${r.nextTier.label || '다음 구간'}» 으로 오른다(남은 ${fmt(r.toNextTier)}). ${nextMonthLabel} 혜택 기준이다.`,
      });
    }
  }
  return out;
}

function installmentText(policy, months) {
  if (!policy) return { months, policy: null, note: `${months}개월 할부 정책이 앱에 없다. 수수료를 모른다` };
  const note = policy.policy_type === '무이자'
    ? `${months}개월 무이자`
    : policy.policy_type === '부분무이자'
      ? `${months}개월 부분무이자(${policy.free_from_sequence || '?'}회차부터 수수료 면제, 연 ${policy.annual_rate}%)`
      : `${months}개월 유이자(연 ${policy.annual_rate}%)`;
  return { months, policy: policy.policy_type, annualRate: policy.annual_rate, note };
}

module.exports = {
  CONFIDENCE,
  OVERSEAS_WORDS,
  purchaseTokens,
  detectOverseas,
  pickMerchant,
  scoreCategoryTokens,
  decideCategory,
  explainCard,
  thresholdText,
  alsoConsiderOf,
  installmentText,
};
