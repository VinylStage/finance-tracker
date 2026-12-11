'use strict';

// 앱의 로컬 HTTP API 를 부르는 클라이언트(ADR 0011).
//
// 브리지는 DB 를 열지 않는다. 감사·잠금·검증·프리뷰는 전부 라우트에 있고, 이
// 클라이언트는 그 라우트만 부른다. 모든 요청에 X-FT-Actor: mcp 를 붙여 감사
// 로그가 사람의 작업과 AI 의 작업을 가른다.

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const DEFAULT_BASE_URL = 'http://127.0.0.1:3000';
const TIMEOUT_MS = 10000;

class AppDownError extends Error {
  constructor(baseUrl, cause) {
    super(`가계부 앱이 꺼져 있습니다(${baseUrl}). 앱 폴더에서 npm start 로 켠 뒤 다시 시도하세요.`);
    this.name = 'AppDownError';
    this.cause = cause;
  }
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

// 루프백이 아닌 주소로는 붙지 않는다. 이 앱은 인증이 없다(ADR 0005).
function resolveBaseUrl(raw = DEFAULT_BASE_URL) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`FT_BASE_URL 형식이 잘못됐습니다: ${raw}`);
  }
  if (url.protocol !== 'http:') throw new Error(`FT_BASE_URL 은 http 여야 합니다: ${raw}`);
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`FT_BASE_URL 은 이 기기(127.0.0.1/localhost)만 허용합니다: ${raw}`);
  }
  return url.origin;
}

function createClient({ baseUrl = DEFAULT_BASE_URL, fetchImpl = globalThis.fetch } = {}) {
  const origin = resolveBaseUrl(baseUrl);

  async function request(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${origin}${path}`, {
        method,
        headers: {
          'X-FT-Actor': 'mcp',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      throw new AppDownError(origin, e);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const msg = (data && data.error) || `요청이 실패했습니다(HTTP ${res.status}).`;
      throw new ApiError(res.status, msg);
    }
    return data;
  }

  return {
    origin,
    get: (path) => request('GET', path),
    // 계산만 하는 POST 에 쓴다(예: 할부 청구 미리보기). 쓰기 툴 게이트는 툴의 write 로 건다.
    post: (path, body) => request('POST', path, body),
    put: (path, body) => request('PUT', path, body),
    del: (path) => request('DELETE', path),
  };
}

module.exports = { createClient, resolveBaseUrl, AppDownError, ApiError, DEFAULT_BASE_URL };
