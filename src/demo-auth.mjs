import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const DEMO_SESSION_COOKIE_NAME = 'quote_ops_session';

export const DEMO_IDENTITIES = Object.freeze({
  OPERATOR: Object.freeze({
    userId: 'OP-KIM-01',
    displayName: '데모 담당자 (견적운영 담당 · 데모 신원)',
    shortName: '데모 담당자',
    role: 'OPERATOR',
    roleLabelKo: '담당자 (세전 100만원 이하 전결 · 초과 상신)'
  }),
  CEO: Object.freeze({
    userId: 'CEO-PARK-01',
    displayName: '데모 대표 (대표이사 · 데모 신원)',
    shortName: '데모 대표',
    role: 'CEO',
    roleLabelKo: '대표 (세전 100만원 초과 최종 승인·반려)'
  })
});

const REDACTED_SECRET_FIELD_NAMES = new Set([
  'approvalToken',
  'tokenHmacSha256',
  'ceoApprovalToken',
  'ceoTokenHmacSha256',
  'operatorApprovalToken',
  'operatorTokenHmacSha256',
  'accessCode',
  'passcode',
  'password',
  'sessionToken',
  'internalCallerSecret',
  'hmacKey'
]);

function sha256Buffer(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest();
}

function base64UrlEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64url');
}

function base64UrlDecode(str) {
  return Buffer.from(str, 'base64url').toString('utf8');
}

function resolveSessionSigningKey() {
  const envSecret = process.env.QUOTE_OPS_APPROVAL_HMAC_KEY;
  if (envSecret && envSecret.trim().length >= 16) {
    return envSecret.trim();
  }
  if (process.env.K_SERVICE) {
    throw new Error(
      'Cloud Run 실행 환경에서는 Secret Manager 기반 QUOTE_OPS_APPROVAL_HMAC_KEY 설정이 필수입니다.'
    );
  }
  return 'quote-ops-local-synthetic-approval-hmac-key-2026-v1';
}

function resolveRoleExpectedPasscode(role) {
  const upperRole = String(role || '').toUpperCase();
  if (upperRole === 'OPERATOR') {
    const val = process.env.QUOTE_OPS_OPERATOR_PASSCODE;
    if (val && val.trim().length >= 8) return val.trim();
    if (process.env.K_SERVICE) {
      throw new Error(
        'Cloud Run 실행 환경에서는 Secret Manager 기반 QUOTE_OPS_OPERATOR_PASSCODE 설정이 필수입니다.'
      );
    }
    return null;
  }
  if (upperRole === 'CEO') {
    const val = process.env.QUOTE_OPS_CEO_PASSCODE;
    if (val && val.trim().length >= 8) return val.trim();
    if (process.env.K_SERVICE) {
      throw new Error(
        'Cloud Run 실행 환경에서는 Secret Manager 기반 QUOTE_OPS_CEO_PASSCODE 설정이 필수입니다.'
      );
    }
    return null;
  }
  return null;
}

export function getAuthConfigurationPublicSummary() {
  const opConfigured = Boolean(
    process.env.QUOTE_OPS_OPERATOR_PASSCODE &&
      process.env.QUOTE_OPS_OPERATOR_PASSCODE.trim().length >= 8
  );
  const ceoConfigured = Boolean(
    process.env.QUOTE_OPS_CEO_PASSCODE && process.env.QUOTE_OPS_CEO_PASSCODE.trim().length >= 8
  );
  return {
    authModel: 'server_signed_httponly_demo_session',
    arbitraryClientNameOrRoleAccepted: false,
    publicDropdownRoleSwitchAllowed: false,
    secretExposedInPublicUiOrLogs: false,
    credentialBackend: process.env.K_SERVICE
      ? 'google_cloud_secret_manager'
      : opConfigured && ceoConfigured
        ? 'local_environment_secret'
        : 'unconfigured_login_disabled',
    rolesConfigured: {
      OPERATOR: opConfigured,
      CEO: ceoConfigured
    },
    availableDemoRoles: [
      {
        role: DEMO_IDENTITIES.OPERATOR.role,
        userId: DEMO_IDENTITIES.OPERATOR.userId,
        displayName: DEMO_IDENTITIES.OPERATOR.displayName,
        roleLabelKo: DEMO_IDENTITIES.OPERATOR.roleLabelKo
      },
      {
        role: DEMO_IDENTITIES.CEO.role,
        userId: DEMO_IDENTITIES.CEO.userId,
        displayName: DEMO_IDENTITIES.CEO.displayName,
        roleLabelKo: DEMO_IDENTITIES.CEO.roleLabelKo
      }
    ],
    demoHowToGuideKo:
      '정식 사내 SSO 계정이 없는 시연 환경을 위해 담당자(OPERATOR)와 대표(CEO)를 각각 독립된 브라우저 세션(예: 일반 창 vs 시크릿 창)에서 Secret Manager/환경변수로 주입된 역할별 비공개 인증코드로 로그인해 서버 서명 HttpOnly 세션 쿠키를 발급받습니다. 이름이나 역할을 요청 본문에 임의로 적어 보내거나 공개 드롭다운만 바꿔서는 승인되지 않습니다.'
  };
}

export function verifyRolePasscodeConstantTime(role, candidateAccessCode) {
  const upperRole = String(role || '').toUpperCase();
  if (!DEMO_IDENTITIES[upperRole]) {
    return { valid: false, reasonCode: 'UNKNOWN_DEMO_ROLE' };
  }
  if (typeof candidateAccessCode !== 'string' || !candidateAccessCode.trim()) {
    return { valid: false, reasonCode: 'MISSING_ACCESS_CODE' };
  }
  let expected;
  try {
    expected = resolveRoleExpectedPasscode(upperRole);
  } catch {
    return { valid: false, reasonCode: 'ROLE_CREDENTIAL_NOT_CONFIGURED' };
  }
  if (!expected) {
    return { valid: false, reasonCode: 'ROLE_CREDENTIAL_NOT_CONFIGURED' };
  }
  const a = sha256Buffer(candidateAccessCode.trim());
  const b = sha256Buffer(expected);
  const matched = timingSafeEqual(a, b);
  return matched
    ? { valid: true, identity: DEMO_IDENTITIES[upperRole] }
    : { valid: false, reasonCode: 'INVALID_ACCESS_CODE' };
}

export function issueSignedDemoSession({ role, ttlSeconds = 3600, now = null }) {
  const upperRole = String(role || '').toUpperCase();
  const identity = DEMO_IDENTITIES[upperRole];
  if (!identity) {
    throw new Error(`지원하지 않는 데모 신원 역할입니다: ${role}`);
  }
  const nowMs = now ? Date.parse(now instanceof Date ? now.toISOString() : String(now)) : Date.now();
  const safeTtl = Math.max(60, Math.min(Number(ttlSeconds) || 3600, 12 * 3600));
  const issuedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + safeTtl * 1000).toISOString();
  const sessionId = `SID-${nowMs}-${randomBytes(6).toString('hex')}`;

  const payload = {
    v: 1,
    sid: sessionId,
    uid: identity.userId,
    name: identity.displayName,
    role: identity.role,
    iat: issuedAt,
    exp: expiresAt,
    nonce: randomBytes(12).toString('hex')
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signature = createHmac('sha256', resolveSessionSigningKey())
    .update(`qops_sess_v1.${encodedPayload}`, 'utf8')
    .digest('base64url');
  const rawCookieValue = `qops_sess_${encodedPayload}.${signature}`;

  return {
    rawCookieValue,
    maxAgeSeconds: safeTtl,
    publicSessionInfo: {
      authenticated: true,
      sessionId,
      user: {
        userId: identity.userId,
        displayName: identity.displayName,
        role: identity.role,
        roleLabelKo: identity.roleLabelKo
      },
      issuedAt,
      expiresAt,
      authMethod: 'server_signed_httponly_cookie'
    }
  };
}

export function buildSetSessionCookieHeader(rawCookieValue, { maxAgeSeconds = 3600, isSecure = false } = {}) {
  const parts = [
    `${DEMO_SESSION_COOKIE_NAME}=${encodeURIComponent(rawCookieValue)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`
  ];
  if (isSecure || Boolean(process.env.K_SERVICE)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function buildClearSessionCookieHeader({ isSecure = false } = {}) {
  const parts = [
    `${DEMO_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecure || Boolean(process.env.K_SERVICE)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function parseCookiesHeader(cookieHeader) {
  const out = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) return out;
  for (const seg of cookieHeader.split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function verifyRequestDemoSession(req, { now = null } = {}) {
  const cookies = parseCookiesHeader(req?.headers?.cookie || '');
  const token = cookies[DEMO_SESSION_COOKIE_NAME];
  if (!token || typeof token !== 'string') {
    return {
      authenticated: false,
      reasonCode: 'NO_SESSION_COOKIE',
      principal: null
    };
  }
  if (!token.startsWith('qops_sess_')) {
    return {
      authenticated: false,
      reasonCode: 'MALFORMED_SESSION_COOKIE',
      principal: null
    };
  }
  const rest = token.slice('qops_sess_'.length);
  const dotIdx = rest.indexOf('.');
  if (dotIdx <= 0 || dotIdx === rest.length - 1) {
    return {
      authenticated: false,
      reasonCode: 'MALFORMED_SESSION_COOKIE',
      principal: null
    };
  }
  const encodedPayload = rest.slice(0, dotIdx);
  const providedSig = rest.slice(dotIdx + 1);
  const expectedSig = createHmac('sha256', resolveSessionSigningKey())
    .update(`qops_sess_v1.${encodedPayload}`, 'utf8')
    .digest('base64url');

  const a = sha256Buffer(providedSig);
  const b = sha256Buffer(expectedSig);
  if (!timingSafeEqual(a, b)) {
    return {
      authenticated: false,
      reasonCode: 'INVALID_SESSION_SIGNATURE',
      principal: null
    };
  }

  let payload;
  try {
    payload = JSON.parse(base64UrlDecode(encodedPayload));
  } catch {
    return {
      authenticated: false,
      reasonCode: 'INVALID_SESSION_PAYLOAD',
      principal: null
    };
  }

  const identity = DEMO_IDENTITIES[payload?.role];
  if (!identity || payload?.uid !== identity.userId) {
    return {
      authenticated: false,
      reasonCode: 'UNKNOWN_SESSION_IDENTITY',
      principal: null
    };
  }

  const checkMs = now ? Date.parse(now instanceof Date ? now.toISOString() : String(now)) : Date.now();
  const expMs = Date.parse(String(payload?.exp || ''));
  if (!Number.isFinite(expMs) || checkMs >= expMs) {
    return {
      authenticated: false,
      reasonCode: 'SESSION_EXPIRED',
      principal: null
    };
  }

  return {
    authenticated: true,
    reasonCode: 'AUTHENTICATED_VALID',
    principal: {
      sessionId: payload.sid,
      userId: identity.userId,
      displayName: identity.displayName,
      shortName: identity.shortName,
      role: identity.role,
      roleLabelKo: identity.roleLabelKo,
      issuedAt: payload.iat,
      expiresAt: payload.exp
    }
  };
}

/**
 * 공개 HTTP 응답·리포트·로그 직렬화 전 모든 비밀·승인토큰·세션토큰·HMAC 서명값을 재귀적으로 제거한다.
 */
export function redactSecretsForPublicOutput(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value
      .replace(/\batok_[A-Za-z0-9_-]+/g, '[REDACTED_INTERNAL_TOKEN]')
      .replace(/\bqops_sess_[A-Za-z0-9._-]+/g, '[REDACTED_SESSION_TOKEN]')
      .replace(/ya29\.[A-Za-z0-9._-]+/gi, '[REDACTED_OAUTH_TOKEN]')
      .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]');
  }
  if (Array.isArray(value)) {
    return value.map(item => redactSecretsForPublicOutput(item));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACTED_SECRET_FIELD_NAMES.has(k)) {
        continue;
      }
      out[k] = redactSecretsForPublicOutput(v);
    }
    return out;
  }
  return value;
}

export function assertZeroSecretsExposed(objOrText, extraForbiddenSecrets = []) {
  const serialized = typeof objOrText === 'string' ? objOrText : JSON.stringify(objOrText);
  const patterns = [
    /\batok_[A-Za-z0-9_-]+/,
    /\bqops_sess_[A-Za-z0-9._-]+/,
    /ya29\.[A-Za-z0-9._-]+/i,
    /AIza[0-9A-Za-z_-]{20,}/,
    /"approvalToken"\s*:/,
    /"ceoApprovalToken"\s*:/,
    /"tokenHmacSha256"\s*:/,
    /"accessCode"\s*:/,
    /"passcode"\s*:/
  ];
  for (const pat of patterns) {
    if (pat.test(serialized)) {
      throw new Error(`비밀/토큰 노출 차단 가드 발동: 패턴(${pat})이 감지되었습니다.`);
    }
  }
  for (const sec of extraForbiddenSecrets) {
    if (typeof sec === 'string' && sec.trim().length >= 4 && serialized.includes(sec.trim())) {
      throw new Error('비밀/역할 패스코드 원문이 출력 데이터에 포함되어 차단되었습니다.');
    }
  }
  return true;
}
