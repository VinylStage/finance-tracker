'use strict';

// 금액은 원 단위 정수와 읽는 문자열을 같이 낸다(ADR 0011). LLM 이 자릿수를
// 틀리지 않게 하려는 것이다.
function won(amount) {
  const value = Math.round(Number(amount) || 0);
  return { value, formatted: `${value.toLocaleString('ko-KR')}원` };
}

module.exports = { won };
