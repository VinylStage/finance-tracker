'use strict';

// 자연어 기간 → { from, to }(#745). 순수 함수다.
//
// LLM 이 자기가 아는 «오늘» 로 날짜를 계산하면 그 오늘이 틀렸을 때 조용히 엉뚱한
// 달을 답한다. 그래서 해석은 앱과 같은 기기의 날짜로 여기서 한다.
//
// 규칙
// - 주는 월요일에 시작한다(앱의 주간 비교와 같다).
// - 진행 중인 기간(이번 주·이번 달·올해·이번 분기)은 오늘까지다. 할부 회차는 미래
//   날짜 거래로 저장되므로 기간 끝까지 잡으면 아직 안 낸 돈이 섞인다.
// - 지난 기간은 꽉 채운다.
// - 연도 없이 말한 달·분기·반기는 가장 최근에 지난(또는 진행 중인) 것이다.
// - 모르는 표현은 추측하지 않는다(resolved: false). «즈음·쯤» 은 ambiguous 로 표시한다.

function pad2(n) {
  return String(n).padStart(2, '0');
}

function ymd(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (d.getFullYear() !== Number(m[1]) || d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return null;
  return d;
}

function addDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}

function monthStart(y, m0) {
  return new Date(y, m0, 1);
}

function monthEnd(y, m0) {
  return new Date(y, m0 + 1, 0);
}

function mondayOf(d) {
  const dow = (d.getDay() + 6) % 7;
  return addDays(d, -dow);
}

function minDate(a, b) {
  return a < b ? a : b;
}

function range(from, to, label) {
  return { from: ymd(from), to: ymd(to), label };
}

// 끝이 오늘을 넘으면 오늘에서 자른다. 시작이 오늘보다 뒤면(미래 기간) 그대로 둔다.
function upToToday(from, to, today, label) {
  if (from > today) return range(from, to, label);
  return range(from, minDate(to, today), label);
}

const YEAR_PREFIX = /^(올해|금년|이번년도|작년|지난해|전년|재작년|(\d{4})년?)/;

function yearOf(prefix, today) {
  if (!prefix) return null;
  const y = today.getFullYear();
  if (/^(올해|금년|이번년도)$/.test(prefix)) return y;
  if (/^(작년|지난해|전년)$/.test(prefix)) return y - 1;
  if (prefix === '재작년') return y - 2;
  const m = /^(\d{4})/.exec(prefix);
  return m ? Number(m[1]) : null;
}

function splitYear(t, today) {
  const m = YEAR_PREFIX.exec(t);
  if (!m) return { year: null, rest: t };
  return { year: yearOf(m[1], today), rest: t.slice(m[1].length) };
}

// 연도 없이 말한 구간: 올해 것이 아직 시작 안 했으면 작년 것이다.
function pickYear(startMonth0, year, today) {
  if (year !== null) return { year, guessed: false };
  const y = today.getFullYear();
  return { year: monthStart(y, startMonth0) > today ? y - 1 : y, guessed: true };
}

function nMonthsBack(today, n) {
  // 같은 날짜의 n달 전 다음 날부터. 말일 넘침은 그 달 말일로 맞춘다.
  const y = today.getFullYear();
  const m0 = today.getMonth() - n;
  const last = monthEnd(y, m0).getDate();
  const start = new Date(y, m0, Math.min(today.getDate(), last));
  return addDays(start, 1);
}

/**
 * @param {string} text 예: '이번 달', '지난주', '작년 3분기', '최근 3개월'
 * @param {string} todayStr 'YYYY-MM-DD'
 * @returns {{resolved: boolean, from?: string, to?: string, label?: string,
 *   ambiguous: boolean, candidates: Array, note?: string, today: string}}
 */
function resolvePeriodText(text, todayStr) {
  const today = parseYmd(todayStr);
  if (!today) throw new TypeError(`today 는 YYYY-MM-DD 여야 한다: ${todayStr}`);
  const base = { today: ymd(today), ambiguous: false, candidates: [] };
  const raw = String(text || '').trim();
  if (!raw) return { ...base, resolved: false, note: '기간이 비어 있다.' };

  let t = raw.replace(/\s+/g, '');
  let fuzzy = false;
  if (/(즈음|쯤|무렵|경|언저리)$/.test(t)) {
    fuzzy = true;
    t = t.replace(/(즈음|쯤|무렵|경|언저리)$/, '');
  }
  t = t.replace(/(동안|사이|중|에|에서|까지)$/, '');

  const done = (r, extra = {}) => ({
    ...base, resolved: true, ...r, ambiguous: fuzzy || Boolean(extra.ambiguous),
    candidates: extra.candidates || [],
    ...(fuzzy ? { note: '«즈음·쯤» 은 정확한 경계가 없다. 이 기간으로 잡았다.' } : {}),
    ...(extra.note ? { note: extra.note } : {}),
  });

  // 명시 날짜·구간
  let m = /^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/.exec(t);
  if (m) {
    const a = parseYmd(m[1]);
    const b = parseYmd(m[2]);
    if (!a || !b || a > b) return { ...base, resolved: false, note: '날짜 구간이 잘못됐다.' };
    return done(range(a, b, `${m[1]}~${m[2]}`));
  }
  m = /^(\d{4}-\d{2}-\d{2})$/.exec(t);
  if (m) {
    const a = parseYmd(m[1]);
    if (!a) return { ...base, resolved: false, note: '없는 날짜다.' };
    return done(range(a, a, m[1]));
  }
  m = /^(\d{4})[-.](\d{1,2})$/.exec(t);
  if (m) {
    const mo = Number(m[2]);
    if (mo < 1 || mo > 12) return { ...base, resolved: false, note: '없는 달이다.' };
    const y = Number(m[1]);
    return done(upToToday(monthStart(y, mo - 1), monthEnd(y, mo - 1), today, `${y}년 ${mo}월`));
  }

  // 날
  if (t === '오늘') return done(range(today, today, '오늘'));
  if (t === '어제') { const d = addDays(today, -1); return done(range(d, d, '어제')); }
  if (/^(그제|그저께)$/.test(t)) { const d = addDays(today, -2); return done(range(d, d, '그제')); }

  // 주
  const mon = mondayOf(today);
  if (/^(이번주|금주|이주)$/.test(t)) return done(range(mon, today, '이번 주'));
  if (/^(지난주|저번주|전주)$/.test(t)) return done(range(addDays(mon, -7), addDays(mon, -1), '지난주'));
  if (/^(지지난주)$/.test(t)) return done(range(addDays(mon, -14), addDays(mon, -8), '지지난주'));

  // 달
  const y = today.getFullYear();
  const m0 = today.getMonth();
  if (/^(이번달|이달|금월|당월|이번월)$/.test(t)) return done(range(monthStart(y, m0), today, '이번 달'));
  if (/^(지난달|저번달|전월|전달)$/.test(t)) return done(range(monthStart(y, m0 - 1), monthEnd(y, m0 - 1), '지난달'));
  if (/^(지지난달)$/.test(t)) return done(range(monthStart(y, m0 - 2), monthEnd(y, m0 - 2), '지지난달'));

  // 해
  if (/^(올해|금년|이번년도|올해들어)$/.test(t)) return done(range(new Date(y, 0, 1), today, '올해'));
  if (/^(작년|지난해|전년|작년도)$/.test(t)) return done(range(new Date(y - 1, 0, 1), new Date(y - 1, 11, 31), '작년'));
  if (t === '재작년') return done(range(new Date(y - 2, 0, 1), new Date(y - 2, 11, 31), '재작년'));
  m = /^(\d{4})년?$/.exec(t);
  if (m) {
    const yy = Number(m[1]);
    return done(upToToday(new Date(yy, 0, 1), new Date(yy, 11, 31), today, `${yy}년`));
  }

  // 분기
  const q = Math.floor(m0 / 3);
  if (/^(이번분기|금분기)$/.test(t)) return done(range(monthStart(y, q * 3), today, '이번 분기'));
  if (/^(지난분기|전분기|저번분기)$/.test(t)) {
    return done(range(monthStart(y, q * 3 - 3), monthEnd(y, q * 3 - 1), '지난 분기'));
  }

  // 최근 N일·주·개월
  m = /^(최근|지난)(\d{1,3})(일|주|주일|개월|달)$/.exec(t);
  if (m) {
    const n = Number(m[2]);
    if (n < 1) return { ...base, resolved: false, note: '기간 길이가 0이다.' };
    if (m[3] === '일') return done(range(addDays(today, -(n - 1)), today, `최근 ${n}일`));
    if (m[3] === '주' || m[3] === '주일') return done(range(addDays(today, -(7 * n - 1)), today, `최근 ${n}주`));
    // 개월은 두 가지로 읽힌다 — 오늘부터 거꾸로 n달, 또는 이번 달을 뺀 꽉 찬 n달.
    const rolling = range(nMonthsBack(today, n), today, `최근 ${n}개월(오늘까지)`);
    const whole = range(monthStart(y, m0 - n), monthEnd(y, m0 - 1), `지난 ${n}개월(이번 달 제외, 꽉 찬 달)`);
    return done(rolling, { ambiguous: true, candidates: [rolling, whole] });
  }

  // 연도 접두 + 월·분기·반기
  const { year, rest } = splitYear(t, today);
  m = /^(\d{1,2})월$/.exec(rest);
  if (m) {
    const mo = Number(m[1]);
    if (mo < 1 || mo > 12) return { ...base, resolved: false, note: '없는 달이다.' };
    const pick = pickYear(mo - 1, year, today);
    return done(upToToday(monthStart(pick.year, mo - 1), monthEnd(pick.year, mo - 1), today, `${pick.year}년 ${mo}월`));
  }
  m = /^([1-4])분기$/.exec(rest);
  if (m) {
    const qq = Number(m[1]) - 1;
    const pick = pickYear(qq * 3, year, today);
    return done(upToToday(monthStart(pick.year, qq * 3), monthEnd(pick.year, qq * 3 + 2), today, `${pick.year}년 ${qq + 1}분기`));
  }
  if (/^(상반기|하반기)$/.test(rest)) {
    const h = rest === '상반기' ? 0 : 6;
    const pick = pickYear(h, year, today);
    return done(upToToday(monthStart(pick.year, h), monthEnd(pick.year, h + 5), today, `${pick.year}년 ${rest}`));
  }

  if (/(추석|설날|설연휴|명절|연휴|크리스마스|휴가|방학)/.test(t)) {
    return { ...base, resolved: false, note: '명절·연휴·휴가 같은 날짜는 해석하지 않는다. 날짜나 달로 말해 달라.' };
  }
  return { ...base, resolved: false, note: `해석하지 못한 기간: ${raw}` };
}

module.exports = { resolvePeriodText, mondayOf, ymd, parseYmd };
