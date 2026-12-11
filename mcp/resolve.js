'use strict';

// 자연어 → 카테고리·가맹점 후보(#745). 순수 함수다.
//
// **확정하지 않는다.** 후보와 점수, 이유를 주고, 점수가 비슷하면 ambiguous 로 표시한다.
// 사용자마다 카테고리 이름이 달라서(식비/외식/음식점…) 하나를 골라 단정하면 틀린 합계를
// 자신 있게 말하게 된다.
//
// 별칭 사전은 코드 상수다(스키마 변경 없음). 같은 묶음 안의 말은 서로의 별칭이다.
// 사용자가 고칠 수 있는 별칭 표는 필요가 확인되면 따로 연다.

const CATEGORY_ALIASES = [
  ['식비', '외식', '음식', '식당', '음식점', '밥', '식사', '배달', '배달음식'],
  ['카페', '커피', '디저트', '간식'],
  ['마트', '장보기', '식료품', '생필품', '편의점', '생활용품'],
  ['교통', '대중교통', '버스', '지하철', '택시', '주유', '기름', '자동차', '차량'],
  ['통신', '휴대폰', '핸드폰', '폰', '인터넷'],
  ['구독', '정기결제', '스트리밍', 'ott', '멤버십'],
  ['쇼핑', '온라인쇼핑', '의류', '옷', '패션', '잡화'],
  ['의료', '병원', '약국', '약', '건강', '의료비'],
  ['주거', '월세', '관리비', '공과금', '전기', '가스', '수도'],
  ['보험', '보험료'],
  ['저축', '적금', '예금', '투자'],
  ['술', '주류', '바', '술집', '회식'],
  ['문화', '여가', '영화', '공연', '취미', '게임', '여행'],
  ['교육', '학원', '강의', '도서', '책'],
  ['경조사', '선물', '축의금', '부조', '조의금'],
  ['미용', '헤어', '화장품', '뷰티'],
  ['급여', '월급', '수입', '월급여'],
];

const MERCHANT_ALIASES = {
  스벅: '스타벅스',
  맥날: '맥도날드',
  버킹: '버거킹',
  롯리: '롯데리아',
  다쏘: '다이소',
  배민: '배달의민족',
  넷플: '넷플릭스',
  유튭: '유튜브',
};

const AMBIGUOUS_GAP = 0.1;
const CONFIDENT = 0.7;

function norm(s) {
  return String(s || '').toLowerCase().replace(/[\s·・/()\-_.]/g, '');
}

// «외식비» «술값» 처럼 뒤에 붙는 말을 떼어 본다.
function stem(s) {
  return norm(s).replace(/(비용|비|값|지출|쓴돈|쓴거)$/, '');
}

function aliasGroupsOf(word) {
  const w = stem(word);
  if (!w) return [];
  return CATEGORY_ALIASES.filter((g) => g.some((a) => norm(a) === w));
}

function sharesAlias(text, name) {
  const groups = aliasGroupsOf(text);
  if (!groups.length) return null;
  const n = norm(name);
  for (const g of groups) {
    const hit = g.find((a) => {
      const na = norm(a);
      return na === n || (na.length >= 2 && n.includes(na));
    });
    if (hit) return g[0];
  }
  return null;
}

function ambiguity(list) {
  if (!list.length) return true;
  if (list[0].score < CONFIDENT) return true;
  return Boolean(list[1] && list[0].score - list[1].score < AMBIGUOUS_GAP);
}

/**
 * @param {string} text
 * @param {Array<{id, name, major_type}>} categories
 * @param {Array<{categoryId, merchant, count}>} [merchantHits] 그 말이 들어간 가맹점의 거래가 어느 분류였나
 */
function scoreCategories(text, categories, merchantHits = []) {
  const t = stem(text);
  const out = new Map();
  const put = (c, score, reason) => {
    const prev = out.get(c.id);
    if (!prev || prev.score < score) {
      out.set(c.id, { id: c.id, name: c.name, majorType: c.major_type, score, reason });
    }
  };
  if (!t) return { candidates: [], ambiguous: true };

  // 분류 이름은 떼지 않는다(«식비» 를 «식» 으로 줄이면 안 된다). 떼는 것은 질의 쪽뿐이다.
  const full = norm(text);
  for (const c of categories) {
    const n = norm(c.name);
    if (!n) continue;
    if (n === t || n === full) put(c, 1, '이름 일치');
    else if (Math.min(n.length, t.length) >= 2 && (n.includes(t) || t.includes(n))) put(c, 0.85, '이름 일부 일치');
    else {
      const alias = sharesAlias(text, c.name);
      if (alias) put(c, 0.7, `별칭(${alias} 묶음)`);
    }
    if (norm(c.major_type) === norm(text)) put(c, 0.6, `대분류 '${c.major_type}'`);
  }
  const byId = new Map(categories.map((c) => [c.id, c]));
  for (const h of merchantHits) {
    const c = byId.get(h.categoryId);
    if (c) put(c, 0.55, `가맹점 '${h.merchant}' 거래 ${h.count}건이 이 분류`);
  }
  const candidates = [...out.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return { candidates, ambiguous: ambiguity(candidates) };
}

// 글자가 순서대로 다 들어 있는가(«스벅» ⊂ «스타벅스»).
function isSubsequence(short, long) {
  let i = 0;
  for (const ch of long) if (ch === short[i]) i += 1;
  return i === short.length;
}

/**
 * @param {string} text
 * @param {string[]} merchants 저장된 가맹점 이름(최근 순)
 * @returns {{term: string|null, candidates: Array<{merchant, score, reason}>, ambiguous: boolean}}
 *   term 은 합계 필터에 쓸 말이다(가맹점 이름 일부 일치).
 */
function scoreMerchants(text, merchants, limit = 10) {
  const t = norm(text);
  if (!t) return { term: null, candidates: [], ambiguous: true };
  const alias = MERCHANT_ALIASES[t] ? norm(MERCHANT_ALIASES[t]) : null;
  const scored = [];
  for (const m of merchants) {
    const n = norm(m);
    if (!n) continue;
    if (n === t) scored.push({ merchant: m, score: 1, reason: '이름 일치' });
    else if (n.includes(t)) scored.push({ merchant: m, score: 0.85, reason: '이름에 포함' });
    else if (alias && n.includes(alias)) scored.push({ merchant: m, score: 0.8, reason: `줄임말(${MERCHANT_ALIASES[t]})` });
    else if (t.length >= 2 && isSubsequence(t, n)) scored.push({ merchant: m, score: 0.5, reason: '글자 순서 일치' });
  }
  scored.sort((a, b) => b.score - a.score);
  const candidates = scored.slice(0, limit);
  // 합계 필터 말: 원문이 이름에 들어가면 원문, 줄임말이면 정식 이름. 글자 순서만 맞으면 고르지 않는다.
  const raw = String(text).trim();
  let term = null;
  if (scored.some((c) => c.merchant.includes(raw))) term = raw;
  else if (scored.some((c) => c.score === 0.8)) term = MERCHANT_ALIASES[t];
  else {
    const strong = scored.filter((c) => c.score >= 0.85);
    if (strong.length === 1) term = strong[0].merchant;
  }
  return { term, candidates, ambiguous: term === null };
}

module.exports = { scoreCategories, scoreMerchants, CATEGORY_ALIASES, MERCHANT_ALIASES, stem, norm };
