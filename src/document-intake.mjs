import {
  REGISTERED_CUSTOMER_ITEM_CONTRACTS,
  findRegisteredContractPair
} from './custom-inquiry.mjs';
import { redactSecretsForPublicOutput } from './demo-auth.mjs';

export const SYNTHETIC_REFERENCE_QUOTES = Object.freeze({
  'QT-SYNTH-20261202-REF500': {
    quoteNumber: 'QT-SYNTH-20261202-REF500',
    isSynthetic: true,
    quoteStatus: 'CONFIRMED',
    customer: {
      customerId: 'CUST-SAMSUNG-SYNTH',
      customerName: '삼성전자',
      customerLabel: '삼성전자 (시연용 가상 고객)'
    },
    item: {
      itemCode: 'PART-A-CONN',
      itemName: 'A커넥터',
      unit: 'EA'
    },
    quantityBreakdown: {
      requestedQty: 500,
      currentAvailableAllocatedQty: 320,
      scheduledInboundAllocatedQty: 180,
      unbackedShortageQty: 0
    },
    pricing: {
      currency: 'KRW',
      taxBasis: 'pre_tax',
      unitPricePreTaxKrw: 2000,
      totalSupplyAmountPreTaxKrw: 1000000
    },
    dateDistinction: {
      requestedCustomerDeliveryDate: '2026-12-18',
      warehouseInboundDates: ['2026-12-14'],
      confirmedCustomerDeliveryDate: null
    },
    contractEvidence: {
      documentId: 'CONTRACT-SAMSUNG-SYNTH-2026',
      version: '2026.11-v1.2'
    }
  }
});

const ISO_DATE_RE = /\b(20\d{2}-\d{2}-\d{2})\b/;
const EMPTY_PLACEHOLDER_RE = /^(?:$|[-–—_./]+|미기재|미정|공란|없음|추후|추후\s*통보|해당\s*없음|N\/A|TBD|NONE)$/i;
const CUSTOMER_LABEL_RE = /^(?:발신\s*거래처|거래처명?|발주처|고객사명?|제안\s*기관|발신[자처인]?|발송처|보내는\s*(?:사람|곳))$/i;
const ITEM_LABEL_RE = /^(?:품목명|품목코드|대상\s*품목|품목)$/i;

function isValidCalendarIsoDate(isoStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoStr || ''))) return false;
  const [y, m, d] = isoStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function isEmptyOrPlaceholder(val) {
  return EMPTY_PLACEHOLDER_RE.test(String(val ?? '').trim());
}

/**
 * 표 행(좌측 헤더 셀 -> 우측 값 셀)과 일반 문단을 모두 결합 가능한 검색 단위로 변환한다.
 * 위치 근거(locationLabel)는 실제 값 셀/문단 좌표를 그대로 보존한다.
 */
function buildSearchableUnits(parsedDoc) {
  const units = [];

  for (const tbl of parsedDoc.tables || []) {
    for (const row of tbl.rows || []) {
      const cells = row.cells || [];
      if (cells.length === 1) {
        // 예: 엑셀에서 A2='발신거래처', B2='' (빈 셀)인 경우 빈 값 라벨 셀도 누락 근거로 보존
        units.push({
          kind: 'empty_value_label',
          label: cells[0].text.trim(),
          value: '',
          combinedText: `${cells[0].text.trim()}: (빈 셀)`,
          locationLabel: cells[0].locationLabel,
          labelLocationLabel: cells[0].locationLabel
        });
      }
      for (let i = 0; i < cells.length; i += 1) {
        if (i + 1 < cells.length) {
          const labelCell = cells[i];
          const valCell = cells[i + 1];
          units.push({
            kind: 'kv_pair',
            label: labelCell.text.trim(),
            value: valCell.text.trim(),
            combinedText: `${labelCell.text.trim()}: ${valCell.text.trim()}`,
            locationLabel: valCell.locationLabel,
            labelLocationLabel: labelCell.locationLabel
          });
        }
      }
    }
  }

  for (const seg of parsedDoc.segments || []) {
    units.push({
      kind: seg.kind,
      label: null,
      value: seg.text,
      combinedText: seg.text,
      locationLabel: seg.locationLabel,
      labelLocationLabel: seg.locationLabel
    });
  }

  return units;
}

function findFieldByPatterns(units, { labelRe, inlineRe, includeEmptyLabel = false }) {
  for (const u of units) {
    if (u.kind === 'kv_pair' && labelRe && labelRe.test(u.label)) {
      return {
        rawValue: u.value.trim(),
        locationLabel: u.locationLabel,
        labelLocationLabel: u.labelLocationLabel,
        excerpt: u.combinedText,
        fromLabel: true
      };
    }
    if (includeEmptyLabel && u.kind === 'empty_value_label' && labelRe && labelRe.test(u.label)) {
      return {
        rawValue: '',
        locationLabel: u.locationLabel,
        labelLocationLabel: u.labelLocationLabel,
        excerpt: u.combinedText,
        fromLabel: true
      };
    }
  }
  if (inlineRe) {
    for (const u of units) {
      const m = u.combinedText.match(inlineRe);
      if (m && m[1] !== undefined) {
        return {
          rawValue: m[1].trim(),
          locationLabel: u.locationLabel,
          labelLocationLabel: u.labelLocationLabel,
          excerpt: u.combinedText,
          fromLabel: false
        };
      }
    }
  }
  return null;
}

function parsePositiveIntWithUnit(str, unitRe) {
  if (!str) return null;
  if (/미기재|미정|추후|공란|TBD/i.test(str) && !/\d/.test(str)) return null;
  const m = String(str).match(unitRe);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isInteger(n) && n > 0 ? n : null;
}

const DECORATIVE_CUSTOMER_PAREN_RE =
  /^(?:시연용\s*가상\s*(?:고객|거래처)|검증용\s*가상\s*(?:고객|거래처)|가상\s*(?:고객|거래처)|가상)$/i;
const ITEM_CODE_TOKEN_RE = /(?<![A-Za-z0-9_-])(PART-[A-Z0-9-]+)(?![A-Za-z0-9_-])/gi;
const KOREAN_ITEM_PARTICLES = '(?:의|을|를|은|는|이|가|과|와|에|로|으로)';
const ITEM_VARIANT_SUFFIX_RE =
  /^\s+(?:플러스|PLUS|PRO|프로|MAX|맥스|MINI|미니|LITE|라이트|신형|개량|NEW|V\d+|MK\d+|\d+)(?![가-힣A-Za-z0-9_-]*(?:개|EA|원|년|월|일|-))/i;
const MULTI_SEPARATOR_RE = /[/,&]|(?:\s+(?:및|또는)\s+)/;

function normalizeEntityToken(str) {
  return String(str ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lookupExactRegisteredCustomerAlias(rawToken) {
  const norm = normalizeEntityToken(rawToken);
  if (!norm) return null;
  for (const reg of REGISTERED_CUSTOMER_ITEM_CONTRACTS) {
    const candidates = [
      reg.customerId,
      reg.customerName,
      reg.customerLabel,
      ...(reg.customerAliases || [])
    ];
    if (candidates.some(a => normalizeEntityToken(a) === norm)) {
      return {
        customerId: reg.customerId,
        customerName: reg.customerName,
        customerLabel: reg.customerLabel
      };
    }
  }
  return null;
}

function lookupExactRegisteredItemAlias(rawToken) {
  const norm = normalizeEntityToken(rawToken);
  if (!norm) return null;
  for (const reg of REGISTERED_CUSTOMER_ITEM_CONTRACTS) {
    const candidates = [reg.itemCode, reg.itemName, ...(reg.itemAliases || [])];
    if (candidates.some(a => normalizeEntityToken(a) === norm)) {
      return {
        itemCode: reg.itemCode,
        itemName: reg.itemName
      };
    }
  }
  return null;
}

/**
 * 필드 값에서 괄호 그룹을 분리한다. 예: "삼성전자 (CUST-SAMSUNG-SYNTH-NEW)" -> main="삼성전자", parens=["CUST-SAMSUNG-SYNTH-NEW"]
 */
function parseStructuredFieldWithParens(rawValue) {
  const s = String(rawValue ?? '').trim();
  const parens = [];
  let depth = 0;
  let buf = '';
  let mainParts = '';
  let balanced = true;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '(') {
      if (depth === 0) {
        buf = '';
      } else {
        buf += ch;
      }
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) {
        balanced = false;
        break;
      }
      if (depth === 0) {
        parens.push(buf.trim());
        mainParts += ' ';
      } else {
        buf += ch;
      }
    } else if (depth === 0) {
      mainParts += ch;
    } else {
      buf += ch;
    }
  }
  if (depth !== 0) balanced = false;
  return {
    balanced,
    mainPart: mainParts.trim().replace(/\s+/g, ' '),
    parens: parens.filter(Boolean)
  };
}

/**
 * 라벨이 붙은 단일 거래처 필드 값을 엄격하게 해석한다.
 * - 등록된 전체 값 또는 명시된 별칭과 정확히 일치할 때만 MATCHED
 * - "삼성전자물류", "제주삼성전자물류", "CUST-SAMSUNG-SYNTH-NEW" 등 유사/확장 문자열은 UNREGISTERED
 * - "삼성전자 (CUST-LGINNOTEK-SYNTH)", "삼성전자 (CUST-SAMSUNG-SYNTH-NEW)", "삼성전자물류 (CUST-SAMSUNG-SYNTH)" 등 상충하는 이름(코드)은 CONFLICT
 * - 복수 업체 병기("삼성전자 / 엘지이노텍")는 AMBIGUOUS
 */
export function resolveStrictCustomerFieldValue(rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed || isEmptyOrPlaceholder(trimmed)) {
    return { status: 'MISSING', customerId: null, customerName: null, customerLabel: null };
  }

  // 1) 전체 문자열이 등록된 명시적 별칭/전체값과 정확히 일치하는지 우선 검사
  const exactWhole = lookupExactRegisteredCustomerAlias(trimmed);
  if (exactWhole) {
    return { status: 'MATCHED', ...exactWhole };
  }

  // 2) 괄호 구문 분석
  const parsed = parseStructuredFieldWithParens(trimmed);
  if (!parsed.balanced) {
    return { status: 'UNREGISTERED', customerId: null, customerName: trimmed, customerLabel: null };
  }

  // 3) 괄호 외부에 복수 거래처 구분자('/', ',', '&', '및', '또는') 존재 시 모호/복수 처리
  if (parsed.mainPart && MULTI_SEPARATOR_RE.test(parsed.mainPart)) {
    const splitParts = parsed.mainPart
      .split(MULTI_SEPARATOR_RE)
      .map(p => p.trim())
      .filter(Boolean);
    if (splitParts.length >= 2) {
      const matchedIds = [
        ...new Set(
          splitParts
            .map(p => lookupExactRegisteredCustomerAlias(p))
            .filter(Boolean)
            .map(m => m.customerId)
        )
      ];
      return {
        status: 'AMBIGUOUS',
        customerId: null,
        customerName: trimmed,
        customerLabel: null,
        matchedCandidates: matchedIds
      };
    }
  }

  // 4) 괄호가 없는 단순 값이면 정확히 등록된 전체값·별칭만 허용 (부분일치 절대 금지)
  if (parsed.parens.length === 0) {
    const m = lookupExactRegisteredCustomerAlias(parsed.mainPart);
    if (m) return { status: 'MATCHED', ...m };
    return { status: 'UNREGISTERED', customerId: null, customerName: trimmed, customerLabel: null };
  }

  // 5) 괄호가 있는 값: 장식용 가상 표기(예: "시연용 가상 고객")만 제외하고 모든 구성 요소를 정확히 검증
  const meaningfulParens = parsed.parens.filter(p => !DECORATIVE_CUSTOMER_PAREN_RE.test(p));
  const tokensToVerify = [
    ...(parsed.mainPart ? [{ kind: 'main', text: parsed.mainPart }] : []),
    ...meaningfulParens.map(p => ({ kind: 'paren', text: p }))
  ];

  const matchedEntities = [];
  const unmatchedTokens = [];
  for (const tok of tokensToVerify) {
    const hit = lookupExactRegisteredCustomerAlias(tok.text);
    if (hit) matchedEntities.push({ ...hit, token: tok.text, kind: tok.kind });
    else unmatchedTokens.push(tok.text);
  }

  const distinctIds = [...new Set(matchedEntities.map(e => e.customerId))];
  if (distinctIds.length >= 2) {
    return {
      status: 'CONFLICT',
      customerId: null,
      customerName: trimmed,
      customerLabel: null,
      conflictDetailKo: `거래처 표기 '${trimmed}' 내부의 이름과 코드가 서로 다른 거래처(${distinctIds.join(', ')})를 가리켜 상충합니다.`
    };
  }
  if (distinctIds.length === 1 && unmatchedTokens.length > 0) {
    return {
      status: 'CONFLICT',
      customerId: null,
      customerName: trimmed,
      customerLabel: null,
      conflictDetailKo: `거래처 표기 '${trimmed}'에서 등록 거래처(${distinctIds[0]})와 미등록/상충 표기(${unmatchedTokens.join(', ')})가 함께 기재되어 확인이 필요합니다.`
    };
  }
  if (distinctIds.length === 1 && unmatchedTokens.length === 0) {
    const only = matchedEntities[0];
    return {
      status: 'MATCHED',
      customerId: only.customerId,
      customerName: only.customerName,
      customerLabel: only.customerLabel
    };
  }

  return { status: 'UNREGISTERED', customerId: null, customerName: trimmed, customerLabel: null };
}

/**
 * 라벨이 붙은 단일 품목 필드 값을 엄격하게 해석한다.
 * - 등록된 전체 값 또는 명시된 별칭과 정확히 일치할 때만 MATCHED
 * - "PART-A-CONN-PLUS", "PART-A-CONN2", "A커넥터 플러스" 등은 UNREGISTERED
 * - "A커넥터 (PART-B-RELAY)", "A커넥터 (PART-A-CONN-PLUS)", "A커넥터 플러스 (PART-A-CONN)" 등 상충 이름(코드)은 CONFLICT
 */
export function resolveStrictItemFieldValue(rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed || isEmptyOrPlaceholder(trimmed)) {
    return { status: 'MISSING', itemCode: null, itemName: null };
  }

  const exactWhole = lookupExactRegisteredItemAlias(trimmed);
  if (exactWhole) {
    return { status: 'MATCHED', ...exactWhole };
  }

  const parsed = parseStructuredFieldWithParens(trimmed);
  if (!parsed.balanced) {
    return { status: 'UNREGISTERED', itemCode: null, itemName: trimmed };
  }

  if (parsed.mainPart && MULTI_SEPARATOR_RE.test(parsed.mainPart)) {
    const splitParts = parsed.mainPart
      .split(MULTI_SEPARATOR_RE)
      .map(p => p.trim())
      .filter(Boolean);
    if (splitParts.length >= 2) {
      return { status: 'AMBIGUOUS', itemCode: null, itemName: trimmed };
    }
  }

  if (parsed.parens.length === 0) {
    const m = lookupExactRegisteredItemAlias(parsed.mainPart);
    if (m) return { status: 'MATCHED', ...m };
    return { status: 'UNREGISTERED', itemCode: null, itemName: trimmed };
  }

  const tokensToVerify = [
    ...(parsed.mainPart ? [{ kind: 'main', text: parsed.mainPart }] : []),
    ...parsed.parens.map(p => ({ kind: 'paren', text: p }))
  ];

  const matchedEntities = [];
  const unmatchedTokens = [];
  for (const tok of tokensToVerify) {
    const hit = lookupExactRegisteredItemAlias(tok.text);
    if (hit) matchedEntities.push({ ...hit, token: tok.text, kind: tok.kind });
    else unmatchedTokens.push(tok.text);
  }

  const distinctCodes = [...new Set(matchedEntities.map(e => e.itemCode))];
  if (distinctCodes.length >= 2) {
    return {
      status: 'CONFLICT',
      itemCode: null,
      itemName: trimmed,
      conflictDetailKo: `품목 표기 '${trimmed}' 내부의 품목명과 품번이 서로 다른 품목(${distinctCodes.join(', ')})을 가리켜 상충합니다.`
    };
  }
  if (distinctCodes.length === 1 && unmatchedTokens.length > 0) {
    return {
      status: 'CONFLICT',
      itemCode: null,
      itemName: trimmed,
      conflictDetailKo: `품목 표기 '${trimmed}'에서 등록 품목(${distinctCodes[0]})과 미등록/상충 표기(${unmatchedTokens.join(', ')})가 함께 기재되어 확인이 필요합니다.`
    };
  }
  if (distinctCodes.length === 1 && unmatchedTokens.length === 0) {
    const only = matchedEntities[0];
    return {
      status: 'MATCHED',
      itemCode: only.itemCode,
      itemName: only.itemName
    };
  }

  return { status: 'UNREGISTERED', itemCode: null, itemName: trimmed };
}

/**
 * 줄글(서술형 문단)에서 경계 기반으로 등록 품목·미등록 품번(PART-A-CONN-PLUS/PART-A-CONN2)·파생 품명(A커넥터 플러스)·상충 이름(코드)을 모두 스캔한다.
 */
function scanProseTextForItems(rawText) {
  const txt = String(rawText ?? '');
  const matchedByCode = new Map();
  const unregisteredTokens = [];
  const conflicts = [];

  // 1) "품명(품번)" 인라인 괄호 상충 검사
  for (const m of txt.matchAll(/([가-힣A-Za-z0-9_-]{2,30}(?:\s+(?:플러스|PLUS|PRO|프로|MAX|맥스|신형))?)\s*\(([^()]{1,60})\)/gi)) {
    const outer = m[1].trim();
    const inner = m[2].trim();
    const outerHit = lookupExactRegisteredItemAlias(outer);
    const innerHit = lookupExactRegisteredItemAlias(inner);
    const innerLooksLikeItemCode = /^PART-/i.test(inner);
    if (outerHit && innerHit && outerHit.itemCode !== innerHit.itemCode) {
      conflicts.push(`${outer}(${inner})`);
    } else if (outerHit && !innerHit && innerLooksLikeItemCode) {
      conflicts.push(`${outer}(${inner})`);
    } else if (!outerHit && innerHit) {
      if (/(?:커넥터|릴레이|부품|PART-|플러스|PLUS)/i.test(outer) && !/^(?:품목|품목명|품목코드|대상품목)$/i.test(outer)) {
        conflicts.push(`${outer}(${inner})`);
      }
    }
  }

  // 2) PART-... 전체 코드 토큰 엄격 매칭 (PART-A-CONN-PLUS, PART-A-CONN2 -> 미등록!)
  for (const m of txt.matchAll(ITEM_CODE_TOKEN_RE)) {
    const codeTok = m[1];
    const hit = lookupExactRegisteredItemAlias(codeTok);
    if (hit) {
      matchedByCode.set(hit.itemCode, hit);
    } else {
      unregisteredTokens.push(codeTok);
    }
  }

  // 3) 경계 기반 등록 품명 별칭 매칭 + 파생 수식어("A커넥터 플러스", "A커넥터2", "A커넥터 PLUS") 차단
  for (const reg of REGISTERED_CUSTOMER_ITEM_CONTRACTS) {
    for (const alias of reg.itemNameAliasesForProse || [reg.itemName]) {
      const extRe = new RegExp(
        `(?<![가-힣A-Za-z0-9_-])(${escapeRegExp(alias)})([가-힣A-Za-z0-9_-]*)`,
        'gi'
      );
      for (const m of txt.matchAll(extRe)) {
        const base = m[1];
        const attachedTail = m[2] || '';
        const afterStr = txt.slice(m.index + m[0].length);

        // 바로 뒤에 한글 조사 외 영숫자/한글이 붙어 있으면 파생 품명(예: A커넥터2, A커넥터플러스)
        if (
          attachedTail &&
          !new RegExp(`^${KOREAN_ITEM_PARTICLES}$`).test(attachedTail)
        ) {
          unregisteredTokens.push(`${base}${attachedTail}`);
          continue;
        }

        // 공백 뒤에 변형 수식어("플러스", "PLUS", "PRO", "2" 등 - 단 "450개" 같은 수량 제외)가 오면 파생 품명
        const variantFollow = afterStr.match(ITEM_VARIANT_SUFFIX_RE);
        if (variantFollow) {
          unregisteredTokens.push(`${base}${variantFollow[0]}`.trim());
          continue;
        }

        matchedByCode.set(reg.itemCode, {
          itemCode: reg.itemCode,
          itemName: reg.itemName
        });
      }
    }
  }

  return {
    matched: [...matchedByCode.values()],
    unregisteredTokens: [...new Set(unregisteredTokens)],
    conflicts: [...new Set(conflicts)]
  };
}

/**
 * 등록된 가상 거래처 목록에서 텍스트가 명시적으로 일치하는 거래처 목록을 반환한다.
 * 단일 필드 값이 엄격 매칭을 통과할 때만 해당 거래처를 반환하며,
 * 유사 상호('삼성전자물류', '제주삼성전자물류'), 미등록 코드('CUST-SAMSUNG-SYNTH-NEW'),
 * 상충 이름(코드)('삼성전자 (CUST-LGINNOTEK-SYNTH)') 등은 절대 매칭하지 않는다.
 */
export function matchRegisteredCustomersInText(rawText) {
  const res = resolveStrictCustomerFieldValue(rawText);
  if (res.status === 'MATCHED') {
    return [
      {
        customerId: res.customerId,
        customerName: res.customerName,
        customerLabel: res.customerLabel
      }
    ];
  }
  return [];
}

/**
 * 등록된 품목 목록에서 텍스트가 명시적으로 일치하는 품목 목록을 반환한다.
 * 유사/확장 품번('PART-A-CONN-PLUS', 'PART-A-CONN2', 'A커넥터 플러스') 및
 * 상충 이름(코드)('A커넥터 (PART-B-RELAY)')은 절대 매칭하지 않는다.
 */
export function matchRegisteredItemsInText(rawText) {
  const res = resolveStrictItemFieldValue(rawText);
  if (res.status === 'MATCHED') {
    return [{ itemCode: res.itemCode, itemName: res.itemName }];
  }
  return [];
}

/**
 * 문서 내 발신 거래처(고객)를 명시적으로 식별한다.
 * - 빈 셀 / 누락 / 미기재 -> status: 'MISSING'
 * - 미등록 업체 / 유사 상호(삼성전자물류, 제주삼성전자물류, CUST-SAMSUNG-SYNTH-NEW 등) -> status: 'UNREGISTERED'
 * - 상충 이름(코드)(삼성전자(CUST-LGINNOTEK-SYNTH), 삼성전자(CUST-SAMSUNG-SYNTH-NEW) 등) -> status: 'CONFLICT'
 * - 복수 거래처 혼재·모호 표기 -> status: 'AMBIGUOUS'
 * - 등록 거래처 1곳만 전체값/명시 별칭으로 일치 -> status: 'MATCHED'
 */
export function resolveExplicitCustomerInDocument(units) {
  // Some parsers return both table cells and a paragraph view. Standalone cells do
  // not carry the sender/recipient role of their row.
  const senderFields = [];
  const proseSenders = [];
  let recipientUnit = null;
  for (const unit of units) {
    if (unit.kind === 'table_cell') continue;
    const isTableField = unit.kind === 'kv_pair' || unit.kind === 'empty_value_label';
    if (isTableField && CUSTOMER_LABEL_RE.test(unit.label)) {
      senderFields.push({ unit, value: unit.value });
      continue;
    }

    const text = (unit.kind === 'empty_value_label' ? unit.label : unit.combinedText).trim();
    // Keep a slash inside a value (e.g. two companies). Split only at another
    // labelled field, so "발신: A / 수신: B" contributes only A as the sender.
    const fields = text.split(/\s*[\/|;]\s*(?=[^:：\/|;\n]{1,20}[:：])/u);
    for (const field of fields) {
      const header = field.match(/^([^:：]{1,20})[:：]\s*(.*)$/u);
      if (header && CUSTOMER_LABEL_RE.test(header[1].trim())) {
        senderFields.push({ unit, value: header[2] });
        continue;
      }
      if (/^(?:수신(?:자|처|인|사|\s*거래처)?|받는\s*(?:사람|곳)|참조|경유)\s*[:：]/u.test(field)) {
        recipientUnit ??= unit;
        continue;
      }
      if (isTableField) continue;
      // The party before "에서/로부터" is the source. A name that only appears
      // in the addressee, document title, or body provides no sender evidence.
      const origin = field.match(/^(?:저희\s+)?([^:：|;\n]+?)(?:\s+(?:[가-힣A-Za-z0-9]+(?:팀|부서|본부)|담당자))?\s*(?:에서|으로부터|로부터)(?=\s|$)/u);
      if (origin) proseSenders.push({ unit, value: origin[1] });
    }
  }

  const candidates = senderFields.length ? senderFields : proseSenders;
  let sender = null;
  for (const { unit, value } of candidates) {
    const result = {
      ...resolveStrictCustomerFieldValue(value),
      rawValue: value,
      locationLabel: unit.locationLabel,
      excerpt: unit.combinedText
    };
    if (result.status !== 'MATCHED') return result;
    if (sender && sender.customerId !== result.customerId) {
      return {
        status: 'AMBIGUOUS', customerId: null, customerLabel: null,
        customerName: [sender.customerName, result.customerName].join(' / '),
        rawValue: [sender.rawValue, value].join(' / '),
        locationLabel: unit.locationLabel, excerpt: unit.combinedText
      };
    }
    sender ??= result;
  }
  return sender ?? {
    status: 'MISSING', customerId: null, customerName: null, customerLabel: null,
    rawValue: '', locationLabel: recipientUnit?.locationLabel ?? units[0]?.locationLabel ?? null,
    excerpt: recipientUnit?.combinedText ?? '문서 내 발신 거래처(고객) 항목 없음'
  };
}

/**
 * 문서 내 품목을 명시적으로 식별한다.
 * - 등록 전체값·명시 별칭 일치만 MATCHED
 * - PART-A-CONN-PLUS, PART-A-CONN2, A커넥터 플러스 등 확장/유사 품번은 UNREGISTERED
 * - 상충 이름(코드)은 CONFLICT
 */
export function resolveExplicitItemInDocument(units) {
  const labeledHit = findFieldByPatterns(units, {
    labelRe: ITEM_LABEL_RE,
    inlineRe: /(?:품목명|품목코드|대상\s*품목)\s*[:：|]\s*([^\n|]*?)(?=\s*\/\s*(?:요청수량|발주수량|희망납기일|요청납품일|발주단가|참조견적번호)\s*[:：]|[\n|]|$)/,
    includeEmptyLabel: true
  });

  if (labeledHit) {
    const strict = resolveStrictItemFieldValue(labeledHit.rawValue);
    return {
      ...strict,
      rawValue: labeledHit.rawValue,
      locationLabel: labeledHit.locationLabel,
      excerpt: labeledHit.excerpt
    };
  }

  const found = new Map();
  let conflictHit = null;
  let unregisteredHit = null;
  for (const u of units) {
    if (u.kind === 'empty_value_label') continue;
    const scan = scanProseTextForItems(u.combinedText);
    if (!conflictHit && scan.conflicts.length > 0) {
      conflictHit = {
        rawValue: scan.conflicts[0],
        locationLabel: u.locationLabel,
        excerpt: u.combinedText
      };
    }
    for (const m of scan.matched) {
      if (!found.has(m.itemCode)) {
        found.set(m.itemCode, {
          ...m,
          rawValue: `${m.itemCode} (${m.itemName})`,
          locationLabel: u.locationLabel,
          excerpt: u.combinedText
        });
      }
    }
    if (!unregisteredHit && scan.unregisteredTokens.length > 0) {
      unregisteredHit = {
        rawValue: scan.unregisteredTokens[0],
        locationLabel: u.locationLabel,
        excerpt: u.combinedText
      };
    }
  }

  if (conflictHit) {
    return {
      status: 'CONFLICT',
      itemCode: null,
      itemName: conflictHit.rawValue,
      conflictDetailKo: `본문 내 품목명과 품번 표기('${conflictHit.rawValue}')가 서로 상충하거나 미등록 품번과 결합되어 있습니다.`,
      rawValue: conflictHit.rawValue,
      locationLabel: conflictHit.locationLabel,
      excerpt: conflictHit.excerpt
    };
  }
  if (found.size === 1 && !unregisteredHit) {
    const only = [...found.values()][0];
    return {
      status: 'MATCHED',
      itemCode: only.itemCode,
      itemName: only.itemName,
      rawValue: only.rawValue,
      locationLabel: only.locationLabel,
      excerpt: only.excerpt
    };
  }
  if (found.size >= 2 || (found.size === 1 && unregisteredHit)) {
    const first = [...found.values()][0];
    return {
      status: 'AMBIGUOUS',
      itemCode: null,
      itemName: unregisteredHit
        ? `${first.itemName} / ${unregisteredHit.rawValue}`
        : [...found.values()].map(v => v.itemName).join(' / '),
      rawValue: first.excerpt,
      locationLabel: first.locationLabel,
      excerpt: first.excerpt
    };
  }
  if (unregisteredHit) {
    return {
      status: 'UNREGISTERED',
      itemCode: null,
      itemName: unregisteredHit.rawValue,
      rawValue: unregisteredHit.rawValue,
      locationLabel: unregisteredHit.locationLabel,
      excerpt: unregisteredHit.excerpt
    };
  }
  return {
    status: 'MISSING',
    itemCode: null,
    itemName: null,
    rawValue: '',
    locationLabel: null,
    excerpt: ''
  };
}

/**
 * 파일 확장자(declaredExtension / formatCode)를 일절 참조하지 않고,
 * 오직 추출된 원문 텍스트와 위치 근거만으로 거래처 요청 업무를 분류·검증한다.
 */
export function classifyAndExtractBusinessDocument(parsedDoc) {
  if (parsedDoc.extractionStatus !== 'OK') {
    return {
      taskCategory: 'HOLD_EXTRACTION_CONFIRMATION_REQUIRED',
      taskLabelKo: '추출 불가 · 담당자 확인 필요 (자동 처리 보류)',
      intakeStatus: 'HOLD_CONFIRMATION_REQUIRED',
      holdReasonCode: parsedDoc.extractionSubcode || 'EXTRACTION_INCOMPLETE',
      majorWritesHeld: true,
      autoOrderConfirmed: false,
      autoContractOrDeliveryPromised: false,
      selectedTools: [],
      selectedToolReasonKo:
        '암호·스캔 이미지·텍스트 미추출 문서는 임의 추정이나 도구 실행 없이 즉시 보류하고 대체 입력을 안내합니다.',
      clarificationQuestions: [
        parsedDoc.extractionWarningKo ||
          '문서 텍스트를 안전하게 추출할 수 없습니다. 암호 해제본 또는 텍스트 표 포함 파일로 다시 제출해 주시겠습니까?'
      ],
      alternativeInputGuidanceKo: parsedDoc.alternativeInputGuidanceKo,
      extractedFields: {},
      evidenceRefs: []
    };
  }

  const units = buildSearchableUnits(parsedDoc);
  const rfqSignals = [];
  const poSignals = [];
  const partnerSignals = [];

  for (const u of units) {
    if (u.kind === 'empty_value_label') continue;
    const txt = u.combinedText;
    const negatesQuoteOrPo = /(?:견적|발주)[^\n]{0,12}(?:아닌|아니며|아닙니다|제외)/.test(txt);

    if (
      !negatesQuoteOrPo &&
      /(?:견적\s*문의|견적\s*요청|견적서\s*회신|Request\s+for\s+Quotation|\bRFQ\b|단가\s*및\s*납기\s*견적|세전\s*견적\s*및\s*수급)/i.test(
        txt
      )
    ) {
      rfqSignals.push({ locationLabel: u.locationLabel, excerpt: txt });
    }
    if (
      !negatesQuoteOrPo &&
      /(?:구매\s*발주서|구매발주\s*\(PO\)|고객\s*구매발주서|\bPurchase\s+Order\b|발주번호\s*[:：]|발주수량|수주\s*검토\s*바랍니다|즉시\s*수주\s*처리)/i.test(
        txt
      )
    ) {
      poSignals.push({ locationLabel: u.locationLabel, excerpt: txt });
    }
    if (
      /(?:기술\s*제휴|사업\s*제휴|제휴\s*제안|협업\s*및\s*사업제휴|업무협약|\bMOU\b|공동\s*실증.*제안|공동개발\s*MOU)/i.test(
        txt
      )
    ) {
      partnerSignals.push({ locationLabel: u.locationLabel, excerpt: txt });
    }
  }

  const detectedIntentTypes = [];
  if (rfqSignals.length > 0) detectedIntentTypes.push('RFQ');
  if (poSignals.length > 0) detectedIntentTypes.push('PURCHASE_ORDER');
  if (partnerSignals.length > 0) detectedIntentTypes.push('PARTNERSHIP_PROPOSAL');

  // 1) 복합 요청 -> 보류
  if (detectedIntentTypes.length >= 2) {
    const compositeEvidence = [
      ...(rfqSignals[0] ? [{ field: 'detectedIntent_RFQ', ...rfqSignals[0] }] : []),
      ...(poSignals[0] ? [{ field: 'detectedIntent_PO', ...poSignals[0] }] : []),
      ...(partnerSignals[0]
        ? [{ field: 'detectedIntent_PARTNERSHIP', ...partnerSignals[0] }]
        : [])
    ];
    return {
      taskCategory: 'HOLD_CLARIFICATION_REQUIRED',
      taskLabelKo: `복합 업무 요청 보류 (${detectedIntentTypes.join(' + ')} 혼재)`,
      intakeStatus: 'HOLD_CONFIRMATION_REQUIRED',
      holdReasonCode: 'COMPOSITE_MULTI_TASK',
      majorWritesHeld: true,
      autoOrderConfirmed: false,
      autoContractOrDeliveryPromised: false,
      selectedTools: [],
      selectedToolReasonKo:
        '한 문서 내에 성격과 결재 경계가 다른 복수 업무가 혼재되어 있어 중대한 사내 쓰기(견적초안·수주대기·제휴함 생성)를 보류하고 담당자 분리 확인을 요청합니다.',
      clarificationQuestions: [
        `문서 내 복수 업무(${detectedIntentTypes.join(', ')})가 함께 기재되어 있습니다(${compositeEvidence
          .map(e => e.locationLabel)
          .join(', ')}). 건별 개별 문서로 분리 접수할지 우선 처리 대상을 지정해 주시겠습니까?`
      ],
      alternativeInputGuidanceKo: null,
      extractedFields: { detectedIntentTypes },
      evidenceRefs: compositeEvidence
    };
  }

  if (detectedIntentTypes.length === 0) {
    return {
      taskCategory: 'HOLD_CLARIFICATION_REQUIRED',
      taskLabelKo: '업무 유형 불명확 보류 (확인 필요)',
      intakeStatus: 'HOLD_CONFIRMATION_REQUIRED',
      holdReasonCode: 'AMBIGUOUS_TASK_INTENT',
      majorWritesHeld: true,
      autoOrderConfirmed: false,
      autoContractOrDeliveryPromised: false,
      selectedTools: [],
      selectedToolReasonKo:
        '문서 본문에서 견적문의(RFQ)·고객 발주서(PO)·협업/제휴 제안 중 명확한 요청 근거를 특정할 수 없어 자동 쓰기를 보류했습니다.',
      clarificationQuestions: [
        '요청하시는 업무 구분(견적문의 / 구매발주 / 협업·제휴 제안)과 대상 품목·수량 또는 제안 목적을 확인해 주시겠습니까?'
      ],
      alternativeInputGuidanceKo: null,
      extractedFields: {},
      evidenceRefs: (parsedDoc.segments || []).slice(0, 2).map(s => ({
        field: 'documentSnippet',
        locationLabel: s.locationLabel,
        excerpt: s.text
      }))
    };
  }

  const primaryIntent = detectedIntentTypes[0];
  const customerRes = resolveExplicitCustomerInDocument(units);
  const itemRes = resolveExplicitItemInDocument(units);

  // ==========================================================================
  // [분류 A] 견적문의 (RFQ) -> 명시적 거래처·품목/계약 일치 시에만 가격 조회·초안 생성 허용
  // ==========================================================================
  if (primaryIntent === 'RFQ') {
    const qtyHit = findFieldByPatterns(units, {
      labelRe: /^(?:요청\s*수량|문의\s*수량|수량)$/i,
      inlineRe: /(?:요청\s*수량|문의\s*수량)\s*[:：|]?\s*([0-9,]+\s*(?:개|EA))/i,
      includeEmptyLabel: true
    });
    const dateHit = findFieldByPatterns(units, {
      labelRe: /^(?:희망\s*납기일?|요청\s*납기일?)$/i,
      inlineRe: /(?:희망\s*납기일?|요청\s*납기일?)\s*[:：|]?\s*(20\d{2}-\d{2}-\d{2})/,
      includeEmptyLabel: true
    });

    const requestedQty = parsePositiveIntWithUnit(qtyHit?.rawValue, /(\d[\d,]*)\s*(?:개|EA)?/i);
    const dateMatch = dateHit?.rawValue?.match(ISO_DATE_RE);
    const requestedDeliveryDate =
      dateMatch && isValidCalendarIsoDate(dateMatch[1]) ? dateMatch[1] : null;

    const evidenceRefs = [
      { field: 'taskIntent', ...rfqSignals[0] },
      ...(customerRes.locationLabel
        ? [{ field: 'customer', locationLabel: customerRes.locationLabel, excerpt: customerRes.excerpt }]
        : []),
      ...(itemRes.locationLabel
        ? [{ field: 'itemCode', locationLabel: itemRes.locationLabel, excerpt: itemRes.excerpt }]
        : []),
      ...(qtyHit ? [{ field: 'requestedQty', locationLabel: qtyHit.locationLabel, excerpt: qtyHit.excerpt }] : []),
      ...(dateHit ? [{ field: 'requestedDeliveryDate', locationLabel: dateHit.locationLabel, excerpt: dateHit.excerpt }] : [])
    ];

    const holdQuestions = [];
    let holdCode = null;

    if (customerRes.status === 'MISSING') {
      holdCode = holdCode || 'CUSTOMER_MISSING_OR_EMPTY';
      holdQuestions.push(
        `발신 거래처(고객)가 비어 있거나 누락되어 있습니다(${customerRes.locationLabel || '문서 내 거래처 항목 없음'}). 기존 등록 거래처(삼성전자 등) 계약 단가로 임의 귀속하지 않고 보류했으니 정확한 거래처명과 적용 계약 여부를 확인해 주시겠습니까?`
      );
    } else if (customerRes.status === 'CONFLICT') {
      holdCode = holdCode || 'CONFLICTING_CUSTOMER_CODE_OR_NAME';
      holdQuestions.push(
        `${customerRes.conflictDetailKo || `발신 거래처 표기('${customerRes.rawValue}')의 이름과 코드가 상충합니다.`} (${customerRes.locationLabel || '위치 미상'}) 타사 계약으로 임의 귀속하지 않고 보류했으니 정확한 단일 거래처와 코드를 확인해 주시겠습니까?`
      );
    } else if (customerRes.status === 'UNREGISTERED') {
      holdCode = holdCode || 'UNREGISTERED_CUSTOMER';
      holdQuestions.push(
        `발신 거래처 '${customerRes.rawValue}'(${customerRes.locationLabel})는 등록된 계약 거래처 마스터에 없는 신규/미등록·유사 상호입니다. 타사 계약 단가로 임의 산출할 수 없어 보류했으니 신규 거래처 등록 및 별도 단가 협의 여부를 확인해 주시겠습니까?`
      );
    } else if (customerRes.status === 'AMBIGUOUS') {
      holdCode = holdCode || 'AMBIGUOUS_CUSTOMER';
      holdQuestions.push(
        `발신 거래처 표기('${customerRes.customerName}', ${customerRes.locationLabel})에 복수 업체가 혼재하거나 모호합니다. 정확한 단일 거래처와 적용 계약을 확인해 주시겠습니까?`
      );
    }

    if (itemRes.status === 'MISSING') {
      holdCode = holdCode || 'MISSING_REQUIRED_FIELDS';
      holdQuestions.push(
        `견적 대상 품목코드(예: PART-A-CONN A커넥터, PART-B-RELAY B릴레이)가 누락되어 있습니다(${itemRes.locationLabel || '품목 항목 없음'}). 대상 품목을 확인해 주시겠습니까?`
      );
    } else if (itemRes.status === 'CONFLICT') {
      holdCode = holdCode || 'CONFLICTING_ITEM_CODE_OR_NAME';
      holdQuestions.push(
        `${itemRes.conflictDetailKo || `품목 표기('${itemRes.rawValue}')의 품명과 품번이 상충합니다.`} (${itemRes.locationLabel || '위치 미상'}) 기존 계약 품목으로 임의 대체하지 않고 보류했으니 정확한 품번을 확인해 주시겠습니까?`
      );
    } else if (itemRes.status === 'UNREGISTERED') {
      holdCode = holdCode || 'UNREGISTERED_ITEM';
      holdQuestions.push(
        `기재된 품목 '${itemRes.rawValue}'(${itemRes.locationLabel})는 등록된 취급 품목 마스터에 없는 미등록·파생 품번/품명입니다. 기존 품목 단가로 임의 치환하지 않고 보류했으니 정확한 품목코드를 확인해 주시겠습니까?`
      );
    } else if (itemRes.status === 'AMBIGUOUS') {
      holdCode = holdCode || 'AMBIGUOUS_ITEM';
      holdQuestions.push(
        `문서에 복수 품목(${itemRes.itemName}, ${itemRes.locationLabel})이 혼재되어 있습니다. 견적 대상 단일 품목을 확인해 주시겠습니까?`
      );
    }

    const contractPair =
      customerRes.status === 'MATCHED' && itemRes.status === 'MATCHED'
        ? findRegisteredContractPair(customerRes.customerId, itemRes.itemCode)
        : null;

    if (customerRes.status === 'MATCHED' && itemRes.status === 'MATCHED' && !contractPair) {
      holdCode = holdCode || 'CUSTOMER_ITEM_CONTRACT_MISMATCH';
      holdQuestions.push(
        `거래처 '${customerRes.customerName}(${customerRes.customerId}, ${customerRes.locationLabel})'와 요청 품목 '${itemRes.itemName}(${itemRes.itemCode}, ${itemRes.locationLabel})' 간 등록된 단가 계약 조합이 존재하지 않습니다. 타 거래처 단가를 임의 적용하지 않고 보류했으니 적용 계약 및 단가 조건을 확인해 주시겠습니까?`
      );
    }

    if (!requestedQty) {
      holdCode = holdCode || 'MISSING_REQUIRED_FIELDS';
      holdQuestions.push(
        `요청 수량이 누락되었거나 미확정 문구(${qtyHit ? `${qtyHit.locationLabel}: "${qtyHit.rawValue}"` : '수량 항목 없음'})로 기재되어 있습니다. 임의 수량(500개 등)으로 채우지 않고 보류했으니 정확한 양의 정수 수량(개)을 확인해 주시겠습니까?`
      );
    }
    if (!requestedDeliveryDate) {
      holdCode = holdCode || 'MISSING_REQUIRED_FIELDS';
      holdQuestions.push(
        `희망 납기일(YYYY-MM-DD)이 누락되었거나 미정(${dateHit ? `${dateHit.locationLabel}: "${dateHit.rawValue}"` : '납기 항목 없음'})입니다. 희망 납기일을 확인해 주시겠습니까?`
      );
    }

    if (holdQuestions.length > 0 || !contractPair) {
      return {
        taskCategory: 'HOLD_CLARIFICATION_REQUIRED',
        taskLabelKo: `견적문의(RFQ) 확인 필요 보류 (${holdCode || 'MISSING_REQUIRED_FIELDS'})`,
        intakeStatus: 'HOLD_CONFIRMATION_REQUIRED',
        holdReasonCode: holdCode || 'MISSING_REQUIRED_FIELDS',
        majorWritesHeld: true,
        autoOrderConfirmed: false,
        autoContractOrDeliveryPromised: false,
        selectedTools: [],
        selectedToolReasonKo:
          '명시적으로 일치하는 등록 거래처·품목/계약 조합 또는 필수 수량·납기가 확인되지 않아 가격 조회 및 견적 초안 생성을 보류(업무 생성 0건)했습니다.',
        clarificationQuestions: holdQuestions,
        alternativeInputGuidanceKo: null,
        extractedFields: {
          intendedTask: 'RFQ',
          customerStatus: customerRes.status,
          customerId: customerRes.customerId,
          customerName: customerRes.rawValue || null,
          itemStatus: itemRes.status,
          itemCode: itemRes.itemCode,
          itemName: itemRes.rawValue || null,
          requestedQty,
          requestedDeliveryDate
        },
        evidenceRefs
      };
    }

    return {
      taskCategory: 'RFQ',
      taskLabelKo: '견적문의 (RFQ · 단가/재고 조회 및 승인 검토 연결)',
      intakeStatus: 'ROUTED_TO_QUOTE_REVIEW',
      holdReasonCode: null,
      majorWritesHeld: false,
      autoOrderConfirmed: false,
      autoContractOrDeliveryPromised: false,
      selectedTools: ['get_inventory', 'get_inbound_schedule(재고 부족 시 조건부)', 'get_customer_unit_price'],
      selectedToolReasonKo:
        `등록 계약 조합(${contractPair.customerId} · ${contractPair.itemCode} · ${contractPair.contractDocumentId})이 명시적으로 일치하므로 읽기 전용 재고·입고·계약단가 조회 후 담당자 승인 대기 견적 초안으로 연결합니다(자동 발송 없음).`,
      clarificationQuestions: [],
      alternativeInputGuidanceKo: null,
      extractedFields: {
        customerId: contractPair.customerId,
        customerName: contractPair.customerName,
        customerLabel: contractPair.customerLabel,
        itemCode: contractPair.itemCode,
        itemName: contractPair.itemName,
        contractDocumentId: contractPair.contractDocumentId,
        requestedQty,
        requestedDeliveryDate,
        scenarioId: contractPair.defaultScenarioId
      },
      evidenceRefs
    };
  }

  // ==========================================================================
  // [분류 B] 고객 발주서 (PURCHASE_ORDER) -> 참조 견적 대조 및 수주 검토 대기 저장
  // ==========================================================================
  if (primaryIntent === 'PURCHASE_ORDER') {
    const poNumHit = findFieldByPatterns(units, {
      labelRe: /^(?:발주\s*번호|PO\s*번호)$/i,
      inlineRe: /\b(PO-[A-Z0-9-]+)\b/
    });
    const refQuoteHit = findFieldByPatterns(units, {
      labelRe: /^(?:참조\s*견적\s*번호|견적\s*번호|기준\s*견적)$/i,
      inlineRe: /\b(QT-[A-Z0-9-]+)\b/
    });
    const qtyHit = findFieldByPatterns(units, {
      labelRe: /^(?:발주\s*수량|주문\s*수량|수량)$/i,
      inlineRe: /(?:발주\s*수량|주문\s*수량)\s*[:：|]?\s*([0-9,]+\s*(?:개|EA))/i
    });
    const priceHit = findFieldByPatterns(units, {
      labelRe: /^(?:발주\s*단가(?:\(세전\))?|적용\s*단가|단가)$/i,
      inlineRe: /(?:발주\s*단가|단가)\s*[:：|]?\s*([0-9,]+\s*원)/i
    });
    const deliveryHit = findFieldByPatterns(units, {
      labelRe: /^(?:요청\s*납품일|희망\s*납기일?|발주\s*납기일?|납기일)$/i,
      inlineRe: /(?:요청\s*납품일|희망\s*납기일?|납기일)\s*[:：|]?\s*(20\d{2}-\d{2}-\d{2})/
    });

    const referenceQuoteNumber =
      refQuoteHit?.rawValue?.match(/\b(QT-[A-Z0-9-]+)\b/)?.[1] || null;
    const poNumber = poNumHit?.rawValue?.match(/\b(PO-[A-Z0-9-]+)\b/)?.[1] || poNumHit?.rawValue || null;
    const orderedQty = parsePositiveIntWithUnit(qtyHit?.rawValue, /(\d[\d,]*)\s*(?:개|EA)?/i);
    const orderedUnitPricePreTaxKrw = parsePositiveIntWithUnit(
      priceHit?.rawValue,
      /(\d[\d,]*)\s*(?:원|KRW)?/i
    );
    const deliveryDateMatch = deliveryHit?.rawValue?.match(ISO_DATE_RE);
    const poRequestedDeliveryDate =
      deliveryDateMatch && isValidCalendarIsoDate(deliveryDateMatch[1])
        ? deliveryDateMatch[1]
        : null;

    const evidenceRefs = [
      { field: 'taskIntent', ...poSignals[0] },
      ...(customerRes.locationLabel
        ? [{ field: 'customer', locationLabel: customerRes.locationLabel, excerpt: customerRes.excerpt }]
        : []),
      ...(poNumHit ? [{ field: 'poNumber', locationLabel: poNumHit.locationLabel, excerpt: poNumHit.excerpt }] : []),
      ...(refQuoteHit
        ? [{ field: 'referenceQuoteNumber', locationLabel: refQuoteHit.locationLabel, excerpt: refQuoteHit.excerpt }]
        : []),
      ...(itemRes.locationLabel
        ? [{ field: 'itemCode', locationLabel: itemRes.locationLabel, excerpt: itemRes.excerpt }]
        : []),
      ...(qtyHit ? [{ field: 'orderedQty', locationLabel: qtyHit.locationLabel, excerpt: qtyHit.excerpt }] : []),
      ...(priceHit
        ? [{ field: 'orderedUnitPricePreTaxKrw', locationLabel: priceHit.locationLabel, excerpt: priceHit.excerpt }]
        : []),
      ...(deliveryHit
        ? [{ field: 'poRequestedDeliveryDate', locationLabel: deliveryHit.locationLabel, excerpt: deliveryHit.excerpt }]
        : [])
    ];

    const missingQuestions = [];
    let poHoldCode = null;

    if (customerRes.status === 'MISSING') {
      poHoldCode = poHoldCode || 'CUSTOMER_MISSING_OR_EMPTY';
      missingQuestions.push(
        `발주처(고객)가 비어 있거나 누락되어 있습니다(${customerRes.locationLabel || '발주처 항목 없음'}). 발주 거래처를 확인해 주시겠습니까?`
      );
    } else if (customerRes.status === 'CONFLICT') {
      poHoldCode = poHoldCode || 'CONFLICTING_CUSTOMER_CODE_OR_NAME';
      missingQuestions.push(
        `${customerRes.conflictDetailKo || `발주처 표기('${customerRes.rawValue}')의 이름과 코드가 상충합니다.`} (${customerRes.locationLabel || '위치 미상'}) 타사 견적에 임의 연결할 수 없어 보류했으니 정확한 발주처와 코드를 확인해 주시겠습니까?`
      );
    } else if (customerRes.status === 'UNREGISTERED') {
      poHoldCode = poHoldCode || 'UNREGISTERED_CUSTOMER';
      missingQuestions.push(
        `발주처 '${customerRes.rawValue}'(${customerRes.locationLabel})는 등록된 계약 거래처가 아닌 미등록·유사 상호입니다. 타사 견적에 임의 연결할 수 없어 보류했으니 거래처를 확인해 주시겠습니까?`
      );
    } else if (customerRes.status === 'AMBIGUOUS') {
      poHoldCode = poHoldCode || 'AMBIGUOUS_CUSTOMER';
      missingQuestions.push(
        `발주처 표기('${customerRes.customerName}', ${customerRes.locationLabel})가 모호합니다. 단일 발주 거래처를 확인해 주시겠습니까?`
      );
    }

    if (!referenceQuoteNumber) {
      poHoldCode = poHoldCode || 'MISSING_REQUIRED_FIELDS';
      missingQuestions.push('발주 대조를 위한 참조 견적번호(QT-...)가 누락되어 있습니다. 기준 견적번호를 확인해 주시겠습니까?');
    }
    if (itemRes.status !== 'MATCHED') {
      poHoldCode =
        poHoldCode ||
        (itemRes.status === 'CONFLICT'
          ? 'CONFLICTING_ITEM_CODE_OR_NAME'
          : itemRes.status === 'UNREGISTERED'
            ? 'UNREGISTERED_ITEM'
            : itemRes.status === 'AMBIGUOUS'
              ? 'AMBIGUOUS_ITEM'
              : 'MISSING_REQUIRED_FIELDS');
      missingQuestions.push(
        itemRes.status === 'CONFLICT'
          ? `${itemRes.conflictDetailKo || `발주 품목 표기('${itemRes.rawValue}')가 상충합니다.`} (${itemRes.locationLabel || '위치 미상'}) 정확한 발주 품번을 확인해 주시겠습니까?`
          : `발주 품목코드/품목명('${itemRes.rawValue || '미기재'}')이 등록 마스터와 명시적으로 일치하지 않습니다(${itemRes.locationLabel || '품목 항목 없음'}). 발주 대상 품목을 확인해 주시겠습니까?`
      );
    }
    if (!orderedQty) {
      poHoldCode = poHoldCode || 'MISSING_REQUIRED_FIELDS';
      missingQuestions.push('발주 수량(개)이 누락되어 있습니다. 발주 수량을 확인해 주시겠습니까?');
    }
    if (!orderedUnitPricePreTaxKrw) {
      poHoldCode = poHoldCode || 'MISSING_REQUIRED_FIELDS';
      missingQuestions.push('발주 세전 단가(원)가 누락되어 있습니다. 발주 단가를 확인해 주시겠습니까?');
    }

    if (missingQuestions.length > 0) {
      return {
        taskCategory: 'HOLD_CLARIFICATION_REQUIRED',
        taskLabelKo: `고객 발주서(PO) 확인 필요 보류 (${poHoldCode || 'MISSING_REQUIRED_FIELDS'})`,
        intakeStatus: 'HOLD_CONFIRMATION_REQUIRED',
        holdReasonCode: poHoldCode || 'MISSING_REQUIRED_FIELDS',
        majorWritesHeld: true,
        autoOrderConfirmed: false,
        autoContractOrDeliveryPromised: false,
        selectedTools: [],
        selectedToolReasonKo:
          '참조 견적 대조에 필요한 명시적 발주 거래처·참조 견적번호·품목·수량·단가가 확인되지 않아 수주 검토 등록을 보류했습니다.',
        clarificationQuestions: missingQuestions,
        alternativeInputGuidanceKo: null,
        extractedFields: {
          intendedTask: 'PURCHASE_ORDER',
          customerId: customerRes.customerId,
          customerName: customerRes.rawValue || null,
          poNumber,
          referenceQuoteNumber,
          itemCode: itemRes.itemCode,
          orderedQty,
          orderedUnitPricePreTaxKrw,
          poRequestedDeliveryDate
        },
        evidenceRefs
      };
    }

    return {
      taskCategory: 'PURCHASE_ORDER',
      taskLabelKo: '고객 발주서 (PO · 참조 견적 비교 및 수주 검토 대기)',
      intakeStatus: 'ROUTED_TO_PO_ORDER_REVIEW',
      holdReasonCode: null,
      majorWritesHeld: false,
      autoOrderConfirmed: false,
      autoContractOrDeliveryPromised: false,
      selectedTools: ['get_reference_quote_for_po', 'compare_po_with_quote_and_stage_order_review'],
      selectedToolReasonKo:
        '고객 구매발주서(PO)이므로 참조 견적서의 거래처·품목·수량·세전 단가·납기 조건과 대조하여 차이 항목과 함께 수주 검토 대기 건(발주 자동 확정 금지)으로 저장합니다.',
      clarificationQuestions: [],
      alternativeInputGuidanceKo: null,
      extractedFields: {
        poNumber: poNumber || 'PO-UNSPECIFIED',
        customerId: customerRes.customerId,
        customerName: customerRes.customerName,
        customerLabel: customerRes.customerLabel,
        referenceQuoteNumber,
        itemCode: itemRes.itemCode,
        itemName: itemRes.itemName,
        orderedQty,
        orderedUnitPricePreTaxKrw,
        orderedTotalPreTaxKrw: orderedQty * orderedUnitPricePreTaxKrw,
        poRequestedDeliveryDate
      },
      evidenceRefs
    };
  }

  // ==========================================================================
  // [분류 C] 협업·제휴 제안 (PARTNERSHIP_PROPOSAL) -> 목적·기한·담당업무 추출 및 검토함 저장
  // ==========================================================================
  const purposeHit = findFieldByPatterns(units, {
    labelRe: /^(?:제안\s*목적|협업\s*목적|추진\s*목적)$/i,
    inlineRe: /(?:제안\s*목적|협업\s*목적)\s*[:：|]\s*([^\n]+)/
  });
  const deadlineHit = findFieldByPatterns(units, {
    labelRe: /^(?:협의\s*기한|회신\s*기한|검토\s*기한)$/i,
    inlineRe: /(?:협의\s*기한|회신\s*기한)\s*[:：|]?\s*(20\d{2}-\d{2}-\d{2})/
  });
  const roleHit = findFieldByPatterns(units, {
    labelRe: /^(?:담당\s*업무|담당\s*부서|협업\s*담당)$/i,
    inlineRe: /(?:담당\s*업무|담당\s*부서)\s*[:：|]\s*([^\n)]+)/
  });

  const proposalPurpose = purposeHit?.rawValue || null;
  const deadlineMatch = deadlineHit?.rawValue?.match(ISO_DATE_RE);
  const consultationDeadline =
    deadlineMatch && isValidCalendarIsoDate(deadlineMatch[1]) ? deadlineMatch[1] : null;
  const assignedDepartmentTask = roleHit?.rawValue || null;
  const partnerOrgRaw = !isEmptyOrPlaceholder(customerRes.rawValue) ? customerRes.rawValue : null;

  const partnerEvidence = [
    { field: 'taskIntent', ...partnerSignals[0] },
    ...(customerRes.locationLabel && partnerOrgRaw
      ? [{ field: 'partnerOrgName', locationLabel: customerRes.locationLabel, excerpt: customerRes.excerpt }]
      : []),
    ...(purposeHit ? [{ field: 'proposalPurpose', locationLabel: purposeHit.locationLabel, excerpt: purposeHit.excerpt }] : []),
    ...(deadlineHit
      ? [{ field: 'consultationDeadline', locationLabel: deadlineHit.locationLabel, excerpt: deadlineHit.excerpt }]
      : []),
    ...(roleHit
      ? [{ field: 'assignedDepartmentTask', locationLabel: roleHit.locationLabel, excerpt: roleHit.excerpt }]
      : [])
  ];

  const partnerMissing = [];
  if (!proposalPurpose) {
    partnerMissing.push('제안 목적이 명시되지 않았습니다. 구체적인 협업·제휴 목적을 확인해 주시겠습니까?');
  }
  if (!consultationDeadline) {
    partnerMissing.push('협의 기한(YYYY-MM-DD)이 누락되어 있습니다. 검토 희망 기한을 확인해 주시겠습니까?');
  }
  if (!assignedDepartmentTask) {
    partnerMissing.push('당사 검토 담당 업무/부서가 지정되지 않았습니다. 협업 대상 직무를 확인해 주시겠습니까?');
  }

  if (partnerMissing.length > 0) {
    return {
      taskCategory: 'HOLD_CLARIFICATION_REQUIRED',
      taskLabelKo: '협업·제휴 제안 필수 항목 누락 보류',
      intakeStatus: 'HOLD_CONFIRMATION_REQUIRED',
      holdReasonCode: 'MISSING_REQUIRED_FIELDS',
      majorWritesHeld: true,
      autoOrderConfirmed: false,
      autoContractOrDeliveryPromised: false,
      selectedTools: [],
      selectedToolReasonKo:
        '협업·제휴 검토 등록에 필요한 제안 목적·협의 기한·담당 업무 중 누락 항목이 있어 검토함 등재를 보류했습니다.',
      clarificationQuestions: partnerMissing,
      alternativeInputGuidanceKo: null,
      extractedFields: {
        intendedTask: 'PARTNERSHIP_PROPOSAL',
        partnerOrgName: partnerOrgRaw,
        customerName: partnerOrgRaw,
        proposalPurpose,
        consultationDeadline,
        assignedDepartmentTask,
        assignedRoleOrDepartment: assignedDepartmentTask
      },
      evidenceRefs: partnerEvidence
    };
  }

  return {
    taskCategory: 'PARTNERSHIP_PROPOSAL',
    taskLabelKo: '협업·제휴 제안 (제안 목적·협의 기한·담당 업무 추출 → 검토함 등재)',
    intakeStatus: 'ROUTED_TO_PARTNERSHIP_REVIEW',
    holdReasonCode: null,
    majorWritesHeld: false,
    autoOrderConfirmed: false,
    autoContractOrDeliveryPromised: false,
    selectedTools: ['stage_partnership_proposal_review'],
    selectedToolReasonKo:
      '물품 견적이나 구매발주가 아닌 기술·사업 제휴 제안이므로 재고/단가 조회 대신 제안 목적·협의 기한·담당 업무를 추출해 협업 검토함 대기 건(계약 자동 약속 금지)으로 저장합니다.',
    clarificationQuestions: [],
    alternativeInputGuidanceKo: null,
    extractedFields: {
      partnerOrgName: partnerOrgRaw || '미기재 외부 제안 기관',
      customerName: partnerOrgRaw || '미기재 외부 제안 기관',
      proposalPurpose,
      consultationDeadline,
      assignedDepartmentTask,
      assignedRoleOrDepartment: assignedDepartmentTask
    },
    evidenceRefs: partnerEvidence
  };
}

/**
 * 인증된 발표자 ADK 실모델 경로에서 모델의 구조화 업무 선택·도구 실행 결과·위치 근거를 검증한다.
 * - 모델 출력 누락 / 파싱 불가 -> HOLD (ADK_MODEL_OUTPUT_MISSING), 절대 일치 처리 금지
 * - 위치 근거 누락 또는 문서에 없는 허위 좌표 -> HOLD (ADK_MODEL_EVIDENCE_INSUFFICIENT)
 * - 선택 업무와 실제 위임 에이전트·MCP 도구 불일치 -> HOLD (ADK_MODEL_TOOL_CHAIN_MISMATCH)
 * - 서버 기준 거래처/계약 가드 또는 원문 수치와 불일치 -> HOLD (ADK_MODEL_SERVER_MISMATCH)
 * - 모두 통과 시 모델이 결정한 업무·도구·근거를 그대로 DB 저장 입력으로 채택한다.
 */
export function verifyAndBuildModelDrivenIntakeDecision({
  parsedDoc,
  modelDecisionBundle,
  groundTruthClassification
}) {
  const bundle = modelDecisionBundle || {};
  const runId = bundle.runId || null;
  const delegatedAgents = Array.isArray(bundle.delegatedAgents) ? bundle.delegatedAgents : [];
  const mcpToolSequence = Array.isArray(bundle.mcpToolSequence) ? bundle.mcpToolSequence : [];
  const triage = bundle.triageOutput && typeof bundle.triageOutput === 'object' ? bundle.triageOutput : null;
  const poOut = bundle.poOutput && typeof bundle.poOutput === 'object' ? bundle.poOutput : null;
  const partnerOut =
    bundle.partnershipOutput && typeof bundle.partnershipOutput === 'object'
      ? bundle.partnershipOutput
      : null;
  const supplyOut =
    bundle.supplyOutput && typeof bundle.supplyOutput === 'object' ? bundle.supplyOutput : null;
  const contractOut =
    bundle.contractOutput && typeof bundle.contractOutput === 'object'
      ? bundle.contractOutput
      : null;

  const validLocations = new Set();
  for (const s of parsedDoc?.segments || []) {
    const lbl = String(s.locationLabel || '').trim();
    if (lbl) {
      validLocations.add(lbl);
      const cellPrefix = lbl.match(/^([^!\s]+![A-Z]+\d+)/);
      if (cellPrefix) validLocations.add(cellPrefix[1]);
    }
    if (s.sheetName && Array.isArray(s.cells)) {
      for (const cell of s.cells) {
        if (cell?.cellRef) validLocations.add(`${s.sheetName}!${cell.cellRef}`);
      }
    }
  }
  const isLocationGrounded = loc => {
    if (validLocations.has(loc)) return true;
    // Excel range 표기(예: 발주내역!A4:B4)는 시작/끝 셀이 실제 파서 좌표에 존재할 때만 근거 인정
    const rangeMatch = loc.match(/^([^!\s]+)!([A-Z]+\d+):([A-Z]+\d+)$/);
    if (rangeMatch) {
      const [, sheet, startCell, endCell] = rangeMatch;
      if (validLocations.has(`${sheet}!${startCell}`) && validLocations.has(`${sheet}!${endCell}`)) {
        return true;
      }
    }
    for (const v of validLocations) {
      if (v.includes(loc) || loc.includes(v)) return true;
    }
    return false;
  };

  function makeHold(holdReasonCode, failures, extraEvidence = []) {
    return {
      decisionSource: 'ADK_MODEL_VERIFICATION_HELD',
      adkVerificationPassed: false,
      taskCategory: 'HOLD_CLARIFICATION_REQUIRED',
      taskLabelKo: `실모델 검증 보류 (${holdReasonCode})`,
      intakeStatus: 'HOLD_CONFIRMATION_REQUIRED',
      holdReasonCode,
      majorWritesHeld: true,
      autoOrderConfirmed: false,
      autoContractOrDeliveryPromised: false,
      selectedTools: mcpToolSequence,
      selectedToolReasonKo: `발표자 ADK 실모델 검증 결과(${holdReasonCode})에 따라 중대한 업무 쓰기를 보류했습니다.`,
      clarificationQuestions: failures,
      alternativeInputGuidanceKo: parsedDoc?.alternativeInputGuidanceKo || null,
      extractedFields: {
        adkChosenTask: triage?.taskCategory || null,
        serverGroundTruthTask: groundTruthClassification?.taskCategory || null
      },
      evidenceRefs:
        extraEvidence.length > 0
          ? extraEvidence
          : groundTruthClassification?.evidenceRefs || [],
      adkExecutionBinding: {
        runId,
        modelCallCount: Number(bundle.modelCallCount ?? 0),
        mcpCallCount: Number(bundle.mcpCallCount ?? 0),
        mcpToolSequence,
        delegatedAgents,
        adkChosenTask: triage?.taskCategory || null,
        serverGroundTruthTask: groundTruthClassification?.taskCategory || null,
        adkVerificationStatus: 'HELD_VERIFICATION_FAILED',
        holdReasonCode,
        verificationFailureReasons: failures
      }
    };
  }

  // 1) 모델 출력 존재 여부 엄격 검사 (출력 누락 시 절대 일치 처리 금지!)
  const ALLOWED_MODEL_TASKS = new Set([
    'RFQ',
    'PURCHASE_ORDER',
    'PARTNERSHIP_PROPOSAL',
    'HOLD_CLARIFICATION_REQUIRED'
  ]);
  if (!triage || !ALLOWED_MODEL_TASKS.has(triage.taskCategory)) {
    return makeHold('ADK_MODEL_OUTPUT_MISSING', [
      '발표자 ADK 실모델(document_triage_agent)의 구조화 업무 분류 출력이 누락되었거나 유효하지 않아 업무 저장을 보류했습니다.'
    ]);
  }

  // 2) 위치 근거 실재성 검증 (문서 파서 좌표 목록과 교차 대조)
  const rawCitations = Array.isArray(triage.evidenceCitations) ? triage.evidenceCitations : [];
  const groundedCitations = rawCitations.filter(c => {
    if (!c || typeof c.locationLabel !== 'string' || !c.locationLabel.trim()) return false;
    return isLocationGrounded(c.locationLabel.trim());
  });

  if (
    triage.taskCategory !== 'HOLD_CLARIFICATION_REQUIRED' &&
    (rawCitations.length === 0 || groundedCitations.length === 0)
  ) {
    return makeHold('ADK_MODEL_EVIDENCE_INSUFFICIENT', [
      '실모델이 제시한 업무 분류에 문서 내 실재 위치 좌표(표/셀 또는 페이지/문단) 근거가 부족하여 업무 저장을 보류했습니다.'
    ]);
  }

  // 3) 모델이 선택한 업무와 실제 위임 에이전트·MCP 도구 실행 정합성 검사
  const toolFailures = [];
  const hasAgent = name => delegatedAgents.includes(name);
  const hasMcpTool = suffix => mcpToolSequence.some(t => String(t).endsWith(suffix));

  if (triage.taskCategory === 'RFQ') {
    if (!hasAgent('supply_agent') || !hasAgent('contract_agent')) {
      toolFailures.push('실모델이 RFQ를 선택했으나 필수 수급/계약 에이전트 위임이 확인되지 않았습니다.');
    }
    if (!hasMcpTool(':get_inventory') || !hasMcpTool(':get_customer_unit_price')) {
      toolFailures.push('실모델이 RFQ를 선택했으나 필수 읽기 MCP(get_inventory, get_customer_unit_price) 호출 근거가 누락되었습니다.');
    }
    if (hasAgent('po_comparison_agent') || hasAgent('partnership_review_agent')) {
      toolFailures.push('실모델이 RFQ 외에 무관한 발주/제휴 에이전트를 호출했습니다.');
    }
  } else if (triage.taskCategory === 'PURCHASE_ORDER') {
    if (!hasAgent('po_comparison_agent') || !hasMcpTool(':get_reference_quote_for_po')) {
      toolFailures.push('실모델이 발주서(PO)를 선택했으나 po_comparison_agent의 get_reference_quote_for_po MCP 호출이 확인되지 않았습니다.');
    }
    if (!poOut || !poOut.referenceQuoteNumber) {
      toolFailures.push('실모델의 po_comparison_agent 구조화 비교 출력이 누락되었습니다.');
    }
    if (hasAgent('supply_agent') || hasAgent('contract_agent') || hasAgent('partnership_review_agent')) {
      toolFailures.push('실모델이 발주서(PO) 외에 무관한 수급/계약/제휴 에이전트를 호출했습니다.');
    }
  } else if (triage.taskCategory === 'PARTNERSHIP_PROPOSAL') {
    if (!hasAgent('partnership_review_agent') || !partnerOut) {
      toolFailures.push('실모델이 협업·제휴를 선택했으나 partnership_review_agent의 구조화 출력이 누락되었습니다.');
    }
    if (hasAgent('supply_agent') || hasAgent('contract_agent') || hasAgent('po_comparison_agent')) {
      toolFailures.push('실모델이 협업·제휴 제안에 무관한 재고/단가/발주 에이전트를 호출했습니다.');
    }
  } else if (triage.taskCategory === 'HOLD_CLARIFICATION_REQUIRED') {
    if (
      hasAgent('supply_agent') ||
      hasAgent('contract_agent') ||
      hasAgent('po_comparison_agent') ||
      hasAgent('partnership_review_agent')
    ) {
      toolFailures.push('실모델이 보류를 선택했으나 하위 업무 에이전트가 호출되었습니다.');
    }
  }

  if (toolFailures.length > 0) {
    return makeHold('ADK_MODEL_TOOL_CHAIN_MISMATCH', toolFailures, groundedCitations);
  }

  // 4) 모델 선택 업무 및 핵심 추출 값과 서버 기준(거래처·계약 가드 및 원문 추출) 교차 대조
  const mismatchFailures = [];
  if (triage.taskCategory !== groundTruthClassification.taskCategory) {
    mismatchFailures.push(
      `실모델 선택 업무(${triage.taskCategory})가 서버 원문·거래처 검증 결과(${groundTruthClassification.taskCategory}${
        groundTruthClassification.holdReasonCode ? `/${groundTruthClassification.holdReasonCode}` : ''
      })와 불일치하여 업무 저장을 보류했습니다.`
    );
  }

  const gtFields = groundTruthClassification.extractedFields || {};
  if (triage.taskCategory === 'RFQ' && mismatchFailures.length === 0) {
    const modelCustMatches = matchRegisteredCustomersInText(triage.customerName || '');
    const modelItemMatches = matchRegisteredItemsInText(triage.itemName || '');
    if (
      modelCustMatches.length !== 1 ||
      modelCustMatches[0].customerId !== gtFields.customerId
    ) {
      mismatchFailures.push(
        `실모델 추출 거래처('${triage.customerName || ''}')가 등록 계약 거래처(${gtFields.customerId})와 명시적으로 일치하지 않습니다.`
      );
    }
    if (modelItemMatches.length !== 1 || modelItemMatches[0].itemCode !== gtFields.itemCode) {
      mismatchFailures.push(
        `실모델 추출 품목('${triage.itemName || ''}')이 등록 품목(${gtFields.itemCode})과 일치하지 않습니다.`
      );
    }
    if (Number(triage.requestedQty) !== Number(gtFields.requestedQty)) {
      mismatchFailures.push(
        `실모델 추출 수량(${triage.requestedQty})이 문서 원문 수량(${gtFields.requestedQty})과 다릅니다.`
      );
    }
    if (String(triage.requestedDeliveryDate || '') !== String(gtFields.requestedDeliveryDate || '')) {
      mismatchFailures.push(
        `실모델 추출 희망납기(${triage.requestedDeliveryDate})가 문서 원문(${gtFields.requestedDeliveryDate})과 다릅니다.`
      );
    }
  } else if (triage.taskCategory === 'PURCHASE_ORDER' && mismatchFailures.length === 0) {
    if (triage.customerName) {
      const poCustRes = resolveStrictCustomerFieldValue(triage.customerName);
      if (poCustRes.status !== 'MATCHED' || poCustRes.customerId !== gtFields.customerId) {
        mismatchFailures.push(
          `실모델 추출 발주 거래처('${triage.customerName}')가 등록 거래처(${gtFields.customerId})와 명시적으로 일치하지 않습니다.`
        );
      }
    }
    if (triage.itemName) {
      const poItemRes = resolveStrictItemFieldValue(triage.itemName);
      if (poItemRes.status !== 'MATCHED' || poItemRes.itemCode !== gtFields.itemCode) {
        mismatchFailures.push(
          `실모델 추출 발주 품목('${triage.itemName}')이 등록 품목(${gtFields.itemCode})과 명시적으로 일치하지 않습니다.`
        );
      }
    }
    if (String(triage.referenceQuoteNumber || '').trim() !== String(gtFields.referenceQuoteNumber || '').trim()) {
      mismatchFailures.push(
        `실모델 참조 견적번호(${triage.referenceQuoteNumber})가 문서 원문(${gtFields.referenceQuoteNumber})과 불일치합니다.`
      );
    }
    if (String(poOut.referenceQuoteNumber || '').trim() !== String(gtFields.referenceQuoteNumber || '').trim()) {
      mismatchFailures.push(
        `po_comparison_agent 조회 견적번호(${poOut.referenceQuoteNumber})가 문서 원문(${gtFields.referenceQuoteNumber})과 불일치합니다.`
      );
    }
    if (Number(triage.requestedQty) !== Number(gtFields.orderedQty)) {
      mismatchFailures.push(
        `실모델 발주 수량(${triage.requestedQty})이 문서 원문(${gtFields.orderedQty})과 불일치합니다.`
      );
    }
    if (Number(triage.unitPricePreTaxKrw) !== Number(gtFields.orderedUnitPricePreTaxKrw)) {
      mismatchFailures.push(
        `실모델 발주 단가(${triage.unitPricePreTaxKrw})가 문서 원문(${gtFields.orderedUnitPricePreTaxKrw})과 불일치합니다.`
      );
    }
  } else if (triage.taskCategory === 'PARTNERSHIP_PROPOSAL' && mismatchFailures.length === 0) {
    if (
      String(triage.consultationDeadline || partnerOut?.consultationDeadline || '').trim() !==
      String(gtFields.consultationDeadline || '').trim()
    ) {
      mismatchFailures.push(
        `실모델 협의기한(${triage.consultationDeadline})이 문서 원문(${gtFields.consultationDeadline})과 불일치합니다.`
      );
    }
    if (!String(partnerOut?.proposalPurpose || triage.proposalPurpose || '').trim()) {
      mismatchFailures.push('실모델 제안 목적 추출이 비어 있습니다.');
    }
    if (!String(partnerOut?.assignedRoleOrDepartment || triage.assignedRoleOrDepartment || '').trim()) {
      mismatchFailures.push('실모델 담당 업무/부서 추출이 비어 있습니다.');
    }
  }

  if (mismatchFailures.length > 0) {
    return makeHold('ADK_MODEL_SERVER_MISMATCH', mismatchFailures, groundedCitations);
  }

  // 5) 모델이 보류를 정당하게 선택한 경우 -> 모델의 보류 결정 그대로 저장
  if (triage.taskCategory === 'HOLD_CLARIFICATION_REQUIRED') {
    const questions =
      Array.isArray(triage.clarificationQuestions) && triage.clarificationQuestions.length > 0
        ? triage.clarificationQuestions
        : groundTruthClassification.clarificationQuestions || ['모델이 확인 필요로 보류했습니다.'];
    return {
      decisionSource: 'VERIFIED_ADK_MODEL_DECISION',
      adkVerificationPassed: true,
      taskCategory: 'HOLD_CLARIFICATION_REQUIRED',
      taskLabelKo: `실모델 확인 필요 보류 (${triage.holdReasonCode || groundTruthClassification.holdReasonCode || 'HOLD'})`,
      intakeStatus: 'HOLD_CONFIRMATION_REQUIRED',
      holdReasonCode: triage.holdReasonCode || groundTruthClassification.holdReasonCode || 'ADK_MODEL_HELD',
      majorWritesHeld: true,
      autoOrderConfirmed: false,
      autoContractOrDeliveryPromised: false,
      selectedTools: [],
      selectedToolReasonKo: triage.classificationSummaryKo || '실모델이 근거 기반으로 중대한 쓰기를 보류했습니다.',
      clarificationQuestions: questions,
      alternativeInputGuidanceKo: parsedDoc?.alternativeInputGuidanceKo || null,
      extractedFields: {
        adkChosenTask: 'HOLD_CLARIFICATION_REQUIRED',
        serverGroundTruthTask: groundTruthClassification.taskCategory
      },
      evidenceRefs: groundedCitations.length > 0 ? groundedCitations : groundTruthClassification.evidenceRefs || [],
      adkExecutionBinding: {
        runId,
        modelCallCount: Number(bundle.modelCallCount ?? 0),
        mcpCallCount: Number(bundle.mcpCallCount ?? 0),
        mcpToolSequence,
        delegatedAgents,
        adkChosenTask: 'HOLD_CLARIFICATION_REQUIRED',
        serverGroundTruthTask: groundTruthClassification.taskCategory,
        adkVerificationStatus: 'VERIFIED_MODEL_HOLD',
        holdReasonCode: triage.holdReasonCode || groundTruthClassification.holdReasonCode || null,
        verificationFailureReasons: []
      }
    };
  }

  // 6) 검증 통과: 모델이 선택한 업무·실제 호출 도구·검증된 필드를 DB 저장 결정으로 직접 채택!
  const verifiedEvidenceRefs = groundedCitations.map(c => ({
    field: String(c.field || 'evidence'),
    locationLabel: String(c.locationLabel).trim(),
    excerpt: String(c.excerpt || '').trim()
  }));

  let extractedFields;
  if (triage.taskCategory === 'RFQ') {
    const pair = findRegisteredContractPair(gtFields.customerId, gtFields.itemCode);
    extractedFields = {
      customerId: pair.customerId,
      customerName: pair.customerName,
      customerLabel: pair.customerLabel,
      itemCode: pair.itemCode,
      itemName: pair.itemName,
      contractDocumentId: pair.contractDocumentId,
      requestedQty: Number(triage.requestedQty),
      requestedDeliveryDate: String(triage.requestedDeliveryDate),
      scenarioId: pair.defaultScenarioId,
      adkSupplyStockStatus: supplyOut?.stockStatus || null,
      adkContractUnitPricePreTaxKrw: contractOut?.unitPricePreTaxKrw ?? null
    };
  } else if (triage.taskCategory === 'PURCHASE_ORDER') {
    extractedFields = {
      poNumber: gtFields.poNumber || 'PO-UNSPECIFIED',
      customerId: gtFields.customerId,
      customerName: gtFields.customerName,
      customerLabel: gtFields.customerLabel,
      referenceQuoteNumber: String(triage.referenceQuoteNumber).trim(),
      itemCode: gtFields.itemCode,
      itemName: gtFields.itemName,
      orderedQty: Number(triage.requestedQty),
      orderedUnitPricePreTaxKrw: Number(triage.unitPricePreTaxKrw),
      orderedTotalPreTaxKrw: Number(triage.requestedQty) * Number(triage.unitPricePreTaxKrw),
      poRequestedDeliveryDate: String(triage.requestedDeliveryDate || gtFields.poRequestedDeliveryDate || ''),
      adkPoComparisonSummaryKo: poOut?.summaryKo || null,
      adkPoReportedDiffCount: Number(poOut?.differenceCount ?? 0),
      rawModelPoOutput: poOut ? structuredClone(poOut) : null
    };
  } else {
    const purpose = String(partnerOut?.proposalPurpose || triage.proposalPurpose).trim();
    const deadline = String(partnerOut?.consultationDeadline || triage.consultationDeadline).trim();
    const roleDept = String(
      partnerOut?.assignedRoleOrDepartment || triage.assignedRoleOrDepartment
    ).trim();
    extractedFields = {
      partnerOrgName: String(triage.customerName || gtFields.partnerOrgName || '가상 제안 기관').trim(),
      customerName: String(triage.customerName || gtFields.partnerOrgName || '가상 제안 기관').trim(),
      proposalPurpose: purpose,
      consultationDeadline: deadline,
      assignedDepartmentTask: roleDept,
      assignedRoleOrDepartment: roleDept
    };
  }

  return {
    decisionSource: 'VERIFIED_ADK_MODEL_DECISION',
    adkVerificationPassed: true,
    taskCategory: triage.taskCategory,
    taskLabelKo: `${groundTruthClassification.taskLabelKo} [검증된 실모델 결정]`,
    intakeStatus: groundTruthClassification.intakeStatus,
    holdReasonCode: null,
    majorWritesHeld: false,
    autoOrderConfirmed: false,
    autoContractOrDeliveryPromised: false,
    selectedTools: mcpToolSequence.length > 0 ? mcpToolSequence : groundTruthClassification.selectedTools,
    selectedToolReasonKo:
      triage.classificationSummaryKo || groundTruthClassification.selectedToolReasonKo,
    clarificationQuestions: [],
    alternativeInputGuidanceKo: null,
    extractedFields,
    evidenceRefs: verifiedEvidenceRefs,
    adkExecutionBinding: {
      runId,
      modelCallCount: Number(bundle.modelCallCount ?? 0),
      mcpCallCount: Number(bundle.mcpCallCount ?? 0),
      mcpToolSequence,
      delegatedAgents,
      adkChosenTask: triage.taskCategory,
      serverGroundTruthTask: groundTruthClassification.taskCategory,
      adkVerificationStatus: 'VERIFIED_MATCHED',
      holdReasonCode: null,
      verificationFailureReasons: []
    }
  };
}

export const PO_CANONICAL_DIFF_FIELDS = Object.freeze([
  'itemCode',
  'quantity',
  'unitPricePreTaxKrw',
  'deliveryDate'
]);

const PO_FIELD_ALIAS_MAP = Object.freeze({
  itemcode: 'itemCode',
  item: 'itemCode',
  item_code: 'itemCode',
  partcode: 'itemCode',
  part_code: 'itemCode',
  part: 'itemCode',
  quantity: 'quantity',
  qty: 'quantity',
  orderedqty: 'quantity',
  ordered_qty: 'quantity',
  unitpricepretaxkrw: 'unitPricePreTaxKrw',
  unitprice: 'unitPricePreTaxKrw',
  unit_price: 'unitPricePreTaxKrw',
  price: 'unitPricePreTaxKrw',
  orderedunitpricepretaxkrw: 'unitPricePreTaxKrw',
  deliverydate: 'deliveryDate',
  delivery_date: 'deliveryDate',
  delivery: 'deliveryDate',
  requesteddeliverydate: 'deliveryDate',
  porequesteddeliverydate: 'deliveryDate'
});

/**
 * PO 비교 항목명을 정규 필드(itemCode | quantity | unitPricePreTaxKrw | deliveryDate)로 매핑한다.
 * 미지원 항목은 null을 반환해 호출부가 명시적으로 검토 필요로 분리할 수 있게 한다.
 */
export function normalizePoComparisonFieldName(rawField) {
  const key = String(rawField ?? '')
    .trim()
    .replace(/[\s-]+/g, '')
    .toLowerCase();
  return PO_FIELD_ALIAS_MAP[key] || null;
}

/**
 * 발표자 실모델(po_comparison_agent)의 PO 차이 목록을 정규 필드별로 중복 병합하고,
 * 서버 기준 비교(comparePurchaseOrderAgainstQuote)와 교차 대조한다.
 * - 모델 원본(rawModelOutput)은 절대 변조하지 않고 그대로 보존한다.
 * - 동일 정규 필드의 중복 항목(예: deliveryDate 2건)은 1건으로 병합해 정규 건수를 맞춘다.
 * - 미지원 항목(unsupportedFields)이나 서버 근거와의 값/판정 충돌(conflicts)은
 *   조용히 덮지 않고 reviewRequired=true 및 명시적 검토 상태로 반환한다.
 */
export function normalizeAndReconcileModelPoComparison({
  modelPoOutput,
  serverComparison
}) {
  if (!modelPoOutput || typeof modelPoOutput !== 'object') {
    return null;
  }

  const rawArray = Array.isArray(modelPoOutput.differences)
    ? modelPoOutput.differences.map(d => ({
        field: String(d?.field ?? '').trim(),
        matched: d?.matched === true ? true : false,
        noteKo: d?.noteKo ? String(d.noteKo).trim() : ''
      }))
    : Array.isArray(modelPoOutput.differenceFields)
      ? modelPoOutput.differenceFields.map(f => ({
          field: String(f ?? '').trim(),
          matched: false,
          noteKo: ''
        }))
      : [];

  const rawDifferenceFields = rawArray.filter(d => !d.matched).map(d => d.field);
  const rawDifferenceCount = Number.isFinite(Number(modelPoOutput.differenceCount))
    ? Number(modelPoOutput.differenceCount)
    : rawDifferenceFields.length;

  const groupedDiffs = new Map();
  const modelClaimedMatchedFields = new Map();
  const unsupportedFields = [];
  const unsupportedEntries = [];
  const conflicts = [];

  for (const entry of rawArray) {
    const canonical = normalizePoComparisonFieldName(entry.field);
    if (!canonical) {
      if (entry.field) {
        unsupportedFields.push(entry.field);
        unsupportedEntries.push({
          rawField: entry.field,
          matched: entry.matched,
          noteKo: entry.noteKo || ''
        });
      }
      continue;
    }

    if (entry.matched === true) {
      if (!modelClaimedMatchedFields.has(canonical)) {
        modelClaimedMatchedFields.set(canonical, []);
      }
      modelClaimedMatchedFields.get(canonical).push(entry);
      continue;
    }

    if (!groupedDiffs.has(canonical)) {
      groupedDiffs.set(canonical, {
        field: canonical,
        matched: false,
        rawEntryCount: 0,
        rawFieldNames: [],
        mergedNotesKo: []
      });
    }
    const bucket = groupedDiffs.get(canonical);
    bucket.rawEntryCount += 1;
    if (entry.field && !bucket.rawFieldNames.includes(entry.field)) {
      bucket.rawFieldNames.push(entry.field);
    }
    if (entry.noteKo && !bucket.mergedNotesKo.includes(entry.noteKo)) {
      bucket.mergedNotesKo.push(entry.noteKo);
    }
  }

  // 같은 정규 필드에 대해 모델이 matched=true와 matched=false를 동시에 출력한 내부 모순 탐지
  for (const field of PO_CANONICAL_DIFF_FIELDS) {
    if (groupedDiffs.has(field) && modelClaimedMatchedFields.has(field)) {
      conflicts.push({
        type: 'INTERNAL_MODEL_FIELD_CONTRADICTION',
        field,
        detailKo: `모델 출력 내 '${field}' 항목이 일치(matched=true)와 불일치(matched=false)로 동시에 보고되어 검토가 필요합니다.`
      });
    }
  }

  const normalizedDifferences = PO_CANONICAL_DIFF_FIELDS.filter(f => groupedDiffs.has(f)).map(f => {
    const g = groupedDiffs.get(f);
    return {
      field: g.field,
      matched: false,
      rawEntryCount: g.rawEntryCount,
      deduplicated: g.rawEntryCount > 1,
      rawFieldNames: g.rawFieldNames,
      mergedNotesKo: g.mergedNotesKo,
      combinedNoteKo: g.mergedNotesKo.join(' / ')
    };
  });

  const duplicateFieldsCollapsed = normalizedDifferences
    .filter(d => d.rawEntryCount > 1)
    .map(d => d.field);
  const collapsedEntryCount = normalizedDifferences.reduce(
    (sum, d) => sum + Math.max(0, d.rawEntryCount - 1),
    0
  );

  // 모델 자체 differenceCount가 비매칭 항목 배열 길이와 불일치(중복 병합으로도 설명 불가)한 경우 감지
  const rawMismatchItemCount = rawArray.filter(e => !e.matched).length;
  if (
    rawArray.length > 0 &&
    Number.isFinite(Number(modelPoOutput.differenceCount)) &&
    rawDifferenceCount !== rawMismatchItemCount &&
    rawDifferenceCount !== normalizedDifferences.length
  ) {
    conflicts.push({
      type: 'RAW_COUNT_ARRAY_INCONSISTENCY',
      field: null,
      modelReportedCount: rawDifferenceCount,
      rawMismatchItemCount,
      detailKo: `모델이 보고한 differenceCount(${rawDifferenceCount})가 실제 차이 항목 수(${rawMismatchItemCount})와 일치하지 않습니다.`
    });
  }

  const serverDiffFields = Array.isArray(serverComparison?.differences)
    ? serverComparison.differences.map(d => d.field)
    : [];
  const serverDiffSet = new Set(serverDiffFields);
  const normalizedDiffFieldSet = new Set(normalizedDifferences.map(d => d.field));

  if (
    typeof modelPoOutput.referenceQuoteFound === 'boolean' &&
    typeof serverComparison?.referenceQuoteFound === 'boolean' &&
    modelPoOutput.referenceQuoteFound !== serverComparison.referenceQuoteFound
  ) {
    conflicts.push({
      type: 'REFERENCE_QUOTE_FOUND_CONFLICT',
      field: 'referenceQuoteNumber',
      modelValue: modelPoOutput.referenceQuoteFound,
      serverValue: serverComparison.referenceQuoteFound,
      detailKo: `참조 견적 조회 결과 충돌: 모델(${modelPoOutput.referenceQuoteFound}) vs 서버(${serverComparison.referenceQuoteFound})`
    });
  }

  // 서버가 차이를 감지했으나 모델이 누락하거나 일치(matched=true)로 주장한 경우
  for (const sField of serverDiffFields) {
    if (!normalizedDiffFieldSet.has(sField)) {
      const claimedMatched = modelClaimedMatchedFields.has(sField);
      conflicts.push({
        type: claimedMatched ? 'MODEL_CLAIMED_MATCHED_ON_SERVER_DIFF' : 'MISSING_SERVER_DIFF_IN_MODEL',
        field: sField,
        serverMatched: false,
        modelMatched: claimedMatched ? true : null,
        detailKo: claimedMatched
          ? `서버 기준에서는 '${sField}' 차이가 감지되었으나 모델은 일치(matched=true)로 판단하여 수동 검토가 필요합니다.`
          : `서버 기준에서 감지된 '${sField}' 차이가 모델 비교 결과에 누락되어 수동 검토가 필요합니다.`
      });
    }
  }

  // 서버가 일치로 판정했으나 모델이 차이로 주장한 경우
  for (const mField of normalizedDiffFieldSet) {
    if (!serverDiffSet.has(mField)) {
      conflicts.push({
        type: 'EXTRA_MODEL_DIFF_NOT_IN_SERVER',
        field: mField,
        serverMatched: true,
        modelMatched: false,
        detailKo: `서버 기준에서는 '${mField}'가 일치하나 모델은 차이로 보고하여 수동 검토가 필요합니다.`
      });
    }
  }

  const uniqueUnsupported = [...new Set(unsupportedFields)];
  const hasUnsupported = uniqueUnsupported.length > 0;
  const hasConflicts = conflicts.length > 0;

  let reconciliationStatus;
  if (hasConflicts && hasUnsupported) {
    reconciliationStatus = 'REVIEW_REQUIRED_CONFLICT_AND_UNSUPPORTED';
  } else if (hasConflicts) {
    reconciliationStatus = 'REVIEW_REQUIRED_MODEL_CONFLICT';
  } else if (hasUnsupported) {
    reconciliationStatus = 'REVIEW_REQUIRED_UNSUPPORTED_FIELD';
  } else if (duplicateFieldsCollapsed.length > 0) {
    reconciliationStatus = 'NORMALIZED_MATCHED_WITH_DEDUP';
  } else {
    reconciliationStatus = 'EXACT_MATCHED';
  }

  const reviewRequired = hasConflicts || hasUnsupported;
  const reviewReasonsKo = [
    ...conflicts.map(c => c.detailKo),
    ...uniqueUnsupported.map(
      f =>
        `모델이 서버 지원 비교 항목(${PO_CANONICAL_DIFF_FIELDS.join(', ')}) 외의 미지원 항목 '${f}'을 보고하여 담당자 검토 상태로 남겼습니다.`
    )
  ];

  return {
    rawModelOutput: {
      referenceQuoteFound: modelPoOutput.referenceQuoteFound ?? null,
      referenceQuoteNumber: modelPoOutput.referenceQuoteNumber ?? null,
      orderReviewStatus: modelPoOutput.orderReviewStatus ?? null,
      rawDifferenceCount,
      rawDifferenceFields,
      rawDifferences: rawArray
    },
    normalizedModel: {
      differenceCount: normalizedDifferences.length,
      differenceFields: normalizedDifferences.map(d => d.field),
      differences: normalizedDifferences,
      duplicateFieldsCollapsed,
      collapsedEntryCount
    },
    serverGroundTruth: {
      referenceQuoteFound: Boolean(serverComparison?.referenceQuoteFound),
      referenceQuoteNumber: serverComparison?.referenceQuoteNumber || null,
      differenceCount: serverDiffFields.length,
      differenceFields: serverDiffFields
    },
    unsupportedFields: uniqueUnsupported,
    unsupportedEntries,
    conflicts,
    reconciliationStatus,
    reviewRequired,
    reviewReasonsKo
  };
}

/**
 * 고객 발주서(PO)와 참조 견적서(사내 견적대장 또는 시연 기준 견적)를 비교해 차이 항목을 산출한다.
 * 발주 확정(orderConfirmed)이나 납기 약속은 절대 자동 수행하지 않는다.
 */
export function comparePurchaseOrderAgainstQuote({ poFields, referenceQuote, evidenceRefs = [] }) {
  const locByField = new Map(evidenceRefs.map(e => [e.field, e.locationLabel]));

  if (!referenceQuote) {
    return {
      referenceQuoteFound: false,
      referenceQuoteNumber: poFields.referenceQuoteNumber,
      allCoreTermsMatched: false,
      differenceCount: 1,
      differences: [
        {
          field: 'referenceQuoteNumber',
          fieldLabelKo: '참조 견적 존재 여부',
          quoteValue: null,
          poValue: poFields.referenceQuoteNumber,
          matched: false,
          severity: 'HIGH',
          evidenceLocation: locByField.get('referenceQuoteNumber') || null,
          noteKo: `사내 견적대장에서 참조 견적번호(${poFields.referenceQuoteNumber})를 찾을 수 없어 수주 확정 전 원본 견적 대조가 필요합니다.`
        }
      ],
      deliveryPromiseCheck: {
        quoteConfirmedCustomerDeliveryDate: null,
        poRequestedDeliveryDate: poFields.poRequestedDeliveryDate,
        deliveryAutoPromised: false,
        noteKo: '참조 견적 미확인 상태이므로 납기 약속 및 수주 확정이 보류됩니다.'
      }
    };
  }

  const quoteItemCode = referenceQuote.item?.itemCode || null;
  const quoteQty = Number(referenceQuote.quantityBreakdown?.requestedQty ?? 0);
  const quoteUnitPrice = Number(referenceQuote.pricing?.unitPricePreTaxKrw ?? 0);
  const quoteReqDate =
    referenceQuote.dateDistinction?.requestedCustomerDeliveryDate ||
    referenceQuote.inquiry?.requestedDeliveryDate ||
    null;
  const quoteConfirmedDate =
    referenceQuote.dateDistinction?.confirmedCustomerDeliveryDate ?? null;

  const comparisons = [
    {
      field: 'itemCode',
      fieldLabelKo: '품목코드',
      quoteValue: quoteItemCode,
      poValue: poFields.itemCode,
      matched: quoteItemCode === poFields.itemCode,
      severity: quoteItemCode === poFields.itemCode ? 'NONE' : 'HIGH',
      evidenceLocation: locByField.get('itemCode') || null,
      noteKo:
        quoteItemCode === poFields.itemCode
          ? `품목코드 일치 (${quoteItemCode})`
          : `품목 불일치: 견적 ${quoteItemCode} vs 발주서 ${poFields.itemCode}`
    },
    {
      field: 'quantity',
      fieldLabelKo: '수량(EA)',
      quoteValue: quoteQty,
      poValue: poFields.orderedQty,
      matched: quoteQty === poFields.orderedQty,
      severity: quoteQty === poFields.orderedQty ? 'NONE' : 'HIGH',
      evidenceLocation: locByField.get('orderedQty') || null,
      noteKo:
        quoteQty === poFields.orderedQty
          ? `발주 수량 일치 (${quoteQty}개)`
          : `수량 차이 발생: 견적 ${quoteQty}개 vs 발주서 ${poFields.orderedQty}개 (${
              poFields.orderedQty - quoteQty > 0
                ? `+${poFields.orderedQty - quoteQty}`
                : poFields.orderedQty - quoteQty
            }개)`
    },
    {
      field: 'unitPricePreTaxKrw',
      fieldLabelKo: '세전 단가(원)',
      quoteValue: quoteUnitPrice,
      poValue: poFields.orderedUnitPricePreTaxKrw,
      matched: quoteUnitPrice === poFields.orderedUnitPricePreTaxKrw,
      severity: quoteUnitPrice === poFields.orderedUnitPricePreTaxKrw ? 'NONE' : 'HIGH',
      evidenceLocation: locByField.get('orderedUnitPricePreTaxKrw') || null,
      noteKo:
        quoteUnitPrice === poFields.orderedUnitPricePreTaxKrw
          ? `계약·견적 세전 단가 일치 (${quoteUnitPrice.toLocaleString('ko-KR')}원)`
          : `단가 불일치: 견적 세전 ${quoteUnitPrice.toLocaleString('ko-KR')}원 vs 발주서 ${poFields.orderedUnitPricePreTaxKrw.toLocaleString('ko-KR')}원`
    },
    {
      field: 'deliveryDate',
      fieldLabelKo: '납기 조건',
      quoteValue: {
        requestedDeliveryDate: quoteReqDate,
        confirmedCustomerDeliveryDate: quoteConfirmedDate
      },
      poValue: poFields.poRequestedDeliveryDate,
      matched:
        poFields.poRequestedDeliveryDate === quoteReqDate && quoteConfirmedDate !== null,
      severity:
        poFields.poRequestedDeliveryDate !== quoteReqDate ? 'HIGH' : 'INFO_CONFIRMATION_NEEDED',
      evidenceLocation: locByField.get('poRequestedDeliveryDate') || null,
      noteKo:
        poFields.poRequestedDeliveryDate !== quoteReqDate
          ? `납기 요청일 변경 감지: 견적 시점 희망일(${quoteReqDate}) vs 발주서 기재일(${poFields.poRequestedDeliveryDate}) · 견적서 고객 납품 확정일=null(미확정)이므로 출하 협의 필요`
          : `발주 희망일(${poFields.poRequestedDeliveryDate})은 견적 희망일과 같으나, 견적서의 고객 납품 확정일은 미확정(null)이므로 수주 담당자 납기 확인 전 자동 약속 불가`
    }
  ];

  const differences = comparisons.filter(c => !c.matched);
  const corePriceItemQtyMatched =
    comparisons[0].matched && comparisons[1].matched && comparisons[2].matched;

  return {
    referenceQuoteFound: true,
    referenceQuoteNumber: referenceQuote.quoteNumber,
    corePriceItemQtyMatched,
    allCoreTermsMatched: differences.length === 0,
    differenceCount: differences.length,
    comparisons,
    differences,
    deliveryPromiseCheck: {
      quoteConfirmedCustomerDeliveryDate: quoteConfirmedDate,
      poRequestedDeliveryDate: poFields.poRequestedDeliveryDate,
      deliveryAutoPromised: false,
      noteKo: '고객 납품 확정일은 자동 약속하지 않으며 담당자 수주 검토 대기로 등록합니다.'
    }
  };
}

/**
 * 공개 목록 및 비인증 조회 시 문서 원문(raw 텍스트·문단 인용구)과 비밀이 절대 노출되지 않도록 정제한다.
 * 서버 인증된 담당자(OPERATOR)/대표(CEO)가 상세 조회할 때만 원문 근거(evidenceRefs)를 포함한다.
 */
export function sanitizeDocumentIntakeRecordForOutput(
  record,
  { includeAuthenticatedSourceEvidence = false } = {}
) {
  if (!record || typeof record !== 'object') return null;

  const locationCoordinatesOnly = (record.evidenceRefs || [])
    .map(e => ({ field: e.field, locationLabel: e.locationLabel }))
    .filter(e => e.locationLabel);

  const basePublic = {
    intakeReceiptNumber: record.intakeReceiptNumber,
    idempotencyKey: record.idempotencyKey,
    fileSha256: record.fileSha256,
    byteLength: record.byteLength,
    isSynthetic: true,
    processingMode: record.processingMode || 'deterministic_server_rule',
    decisionSource: record.decisionSource || 'DETERMINISTIC_SERVER_RULE',
    liveModelUsed: Boolean(record.liveModelUsed),
    linkedAgentRunId: record.linkedAgentRunId || null,
    adkExecutionBinding: record.adkExecutionBinding || null,
    format: record.format,
    declaredExtension: record.declaredExtension,
    extensionMismatchDetected: Boolean(record.extensionMismatchDetected),
    extractionStatus: record.extractionStatus,
    extractionSubcode: record.extractionSubcode || null,
    extractionWarningKo: record.extractionWarningKo || null,
    alternativeInputGuidanceKo: record.alternativeInputGuidanceKo || null,
    unextractedImageCount: record.unextractedImageCount ?? 0,
    securityFlags: {
      macroDetected: Boolean(record.securityFlags?.macroDetected),
      scriptDetected: Boolean(record.securityFlags?.scriptDetected),
      externalLinksDetected: Boolean(record.securityFlags?.externalLinksDetected),
      executedAnyCodeOrLink: false
    },
    taskCategory: record.taskCategory,
    taskLabelKo: record.taskLabelKo,
    intakeStatus: record.intakeStatus,
    holdReasonCode: record.holdReasonCode || null,
    majorWritesHeld: Boolean(record.majorWritesHeld),
    autoOrderConfirmed: false,
    autoContractOrDeliveryPromised: false,
    selectedTools: record.selectedTools || [],
    selectedToolReasonKo: record.selectedToolReasonKo || '',
    clarificationQuestions: record.clarificationQuestions || [],
    locationCoordinatesOnly,
    linkedTargetType: record.linkedTargetType || null,
    linkedTargetId: record.linkedTargetId || null,
    linkedSecondaryId: record.linkedSecondaryId || null,
    summaryMetrics: record.summaryMetrics || {},
    uploadedByRole: record.uploadedByRole || null,
    createdAt: record.createdAt,
    sourceTextVisibility: includeAuthenticatedSourceEvidence
      ? 'AUTHENTICATED_REVIEWER_VISIBLE'
      : 'REDACTED_IN_PUBLIC_LIST_AND_LOGS'
  };

  if (includeAuthenticatedSourceEvidence) {
    basePublic.extractedFields = record.extractedFields || {};
    basePublic.evidenceRefs = record.evidenceRefs || [];
    basePublic.extractedSegmentsPreview = (record.extractedSegmentsPreview || []).slice(0, 30);
  }

  return redactSecretsForPublicOutput(basePublic);
}
