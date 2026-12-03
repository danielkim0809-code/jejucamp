import { readFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export const rootDir = fileURLToPath(new URL('../', import.meta.url));
export const fixturesPath = resolve(rootDir, 'data', 'synthetic-fixtures.json');
export const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8'));

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// 로드 시점 가상 계약 원문 파일과 조항 인용구 정합성 강제 검증
export const verifiedContracts = new Map();
for (const contract of fixtures.contracts) {
  const fullPath = resolve(rootDir, contract.relativePath);
  const rawMarkdown = readFileSync(fullPath, 'utf8');
  for (const clause of contract.clauses) {
    if (!rawMarkdown.includes(clause.verbatimQuote)) {
      throw new Error(
        `계약 원문 인용 불일치: ${contract.documentId} (${contract.version}) / ${clause.clauseId}`
      );
    }
  }
  verifiedContracts.set(contract.documentId, {
    ...contract,
    documentSha256: sha256(rawMarkdown),
    clausesById: new Map(contract.clauses.map(c => [c.clauseId, c]))
  });
}

export function resolveScenarioMaterializedData(scenarioId) {
  const override = fixtures.scenarioOverrides[scenarioId];
  if (!override) {
    throw new Error(`지원하지 않는 시나리오입니다: ${scenarioId}`);
  }
  const baseItems = override.items || fixtures.items;
  return {
    datasetMeta: fixtures.datasetMeta,
    scenarioId: override.scenarioId,
    scenarioTitle: override.title,
    isPrimaryPair: Boolean(override.isPrimaryPair),
    inquiry: override.inquiry || fixtures.inquiry,
    customers: override.customers || fixtures.customers,
    contracts: [...verifiedContracts.values()].map(({ clausesById, ...rest }) => rest),
    items: baseItems.map(item => ({
      ...item,
      availableQty: override.inventory[item.itemCode]
    })),
    inboundSchedules:
      override.inboundSchedules !== undefined ? override.inboundSchedules : fixtures.inboundSchedules,
    customerUnitPrices: override.customerUnitPrices || fixtures.customerUnitPrices
  };
}

export function seedScenarioDatabase(dbPath, scenarioId) {
  const data = resolveScenarioMaterializedData(scenarioId);
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode=DELETE;
    PRAGMA busy_timeout=5000;
    DROP TABLE IF EXISTS customer_unit_prices;
    DROP TABLE IF EXISTS contract_clauses;
    DROP TABLE IF EXISTS contract_documents;
    DROP TABLE IF EXISTS inbound_schedules;
    DROP TABLE IF EXISTS inventory_items;
    DROP TABLE IF EXISTS customers;
    DROP TABLE IF EXISTS metadata;

    CREATE TABLE metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE customers (
      customer_id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL UNIQUE,
      display_label TEXT NOT NULL,
      is_synthetic INTEGER NOT NULL
    );
    CREATE TABLE inventory_items (
      item_code TEXT PRIMARY KEY,
      item_name TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      unit TEXT NOT NULL,
      warehouse_code TEXT NOT NULL,
      available_qty INTEGER NOT NULL,
      is_synthetic INTEGER NOT NULL
    );
    CREATE TABLE inbound_schedules (
      schedule_id TEXT PRIMARY KEY,
      item_code TEXT NOT NULL,
      scheduled_qty INTEGER NOT NULL,
      unit TEXT NOT NULL,
      warehouse_inbound_date TEXT NOT NULL,
      date_type TEXT NOT NULL,
      confirmed_customer_delivery_date TEXT,
      lead_time_note TEXT NOT NULL,
      is_synthetic INTEGER NOT NULL
    );
    CREATE TABLE contract_documents (
      document_id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      title TEXT NOT NULL,
      version TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      document_sha256 TEXT NOT NULL,
      effective_from TEXT NOT NULL,
      effective_to TEXT NOT NULL,
      is_synthetic INTEGER NOT NULL
    );
    CREATE TABLE contract_clauses (
      clause_id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL,
      clause_role TEXT NOT NULL,
      article_title TEXT NOT NULL,
      verbatim_quote TEXT NOT NULL
    );
    CREATE TABLE customer_unit_prices (
      price_id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      item_code TEXT NOT NULL,
      contract_document_id TEXT NOT NULL,
      price_clause_id TEXT NOT NULL,
      split_clause_id TEXT NOT NULL,
      unbacked_clause_id TEXT NOT NULL,
      unit_price_krw INTEGER NOT NULL,
      currency TEXT NOT NULL,
      tax_basis TEXT NOT NULL,
      tax_label TEXT NOT NULL,
      effective_from TEXT NOT NULL,
      effective_to TEXT NOT NULL,
      is_synthetic INTEGER NOT NULL,
      UNIQUE(customer_id, item_code)
    );
  `);

  const putMeta = db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?)');
  putMeta.run('scenario_id', data.scenarioId);
  putMeta.run('scenario_title', data.scenarioTitle);
  putMeta.run('as_of_date', data.datasetMeta.asOfDate);
  putMeta.run('synthetic_notice', data.datasetMeta.notice);

  const putCustomer = db.prepare(
    'INSERT INTO customers (customer_id, customer_name, display_label, is_synthetic) VALUES (?, ?, ?, ?)'
  );
  for (const c of data.customers) {
    putCustomer.run(c.customerId, c.customerName, c.displayLabel, c.isSynthetic ? 1 : 0);
  }

  const putItem = db.prepare(
    `INSERT INTO inventory_items
      (item_code, item_name, category, unit, warehouse_code, available_qty, is_synthetic)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  for (const item of data.items) {
    putItem.run(
      item.itemCode,
      item.itemName,
      item.category,
      item.unit,
      item.warehouseCode,
      item.availableQty,
      item.isSynthetic ? 1 : 0
    );
  }

  const putInbound = db.prepare(
    `INSERT INTO inbound_schedules
      (schedule_id, item_code, scheduled_qty, unit, warehouse_inbound_date, date_type, confirmed_customer_delivery_date, lead_time_note, is_synthetic)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const row of data.inboundSchedules) {
    putInbound.run(
      row.scheduleId,
      row.itemCode,
      row.scheduledQty,
      row.unit,
      row.warehouseInboundDate,
      row.dateType,
      row.confirmedCustomerDeliveryDate,
      row.leadTimeNote,
      row.isSynthetic ? 1 : 0
    );
  }

  const putContract = db.prepare(
    `INSERT INTO contract_documents
      (document_id, customer_id, title, version, relative_path, document_sha256, effective_from, effective_to, is_synthetic)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const putClause = db.prepare(
    `INSERT INTO contract_clauses
      (clause_id, document_id, clause_role, article_title, verbatim_quote)
     VALUES (?, ?, ?, ?, ?)`
  );
  for (const doc of data.contracts) {
    putContract.run(
      doc.documentId,
      doc.customerId,
      doc.title,
      doc.version,
      doc.relativePath,
      doc.documentSha256,
      doc.effectiveFrom,
      doc.effectiveTo,
      doc.isSynthetic ? 1 : 0
    );
    for (const clause of doc.clauses) {
      putClause.run(
        clause.clauseId,
        doc.documentId,
        clause.clauseRole,
        clause.articleTitle,
        clause.verbatimQuote
      );
    }
  }

  const putPrice = db.prepare(
    `INSERT INTO customer_unit_prices
      (price_id, customer_id, item_code, contract_document_id, price_clause_id, split_clause_id, unbacked_clause_id, unit_price_krw, currency, tax_basis, tax_label, effective_from, effective_to, is_synthetic)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const p of data.customerUnitPrices) {
    putPrice.run(
      p.priceId,
      p.customerId,
      p.itemCode,
      p.contractDocumentId,
      p.priceClauseId,
      p.splitClauseId,
      p.unbackedClauseId,
      p.unitPriceKrw,
      p.currency,
      p.taxBasis,
      p.taxLabel,
      p.effectiveFrom,
      p.effectiveTo,
      p.isSynthetic ? 1 : 0
    );
  }

  db.close();
  return dbPath;
}

export function openReadOnlyStore(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });

  const getMetaStmt = db.prepare('SELECT key, value FROM metadata');
  const findItemStmt = db.prepare(
    'SELECT * FROM inventory_items WHERE item_code = ? OR item_name = ?'
  );
  const findCustomerStmt = db.prepare(
    'SELECT * FROM customers WHERE customer_id = ? OR customer_name = ?'
  );
  const listInboundStmt = db.prepare(
    'SELECT * FROM inbound_schedules WHERE item_code = ? ORDER BY warehouse_inbound_date ASC, schedule_id ASC'
  );
  const findPriceStmt = db.prepare(
    'SELECT * FROM customer_unit_prices WHERE customer_id = ? AND item_code = ?'
  );
  const findContractStmt = db.prepare(
    'SELECT * FROM contract_documents WHERE document_id = ?'
  );
  const findClauseStmt = db.prepare(
    'SELECT * FROM contract_clauses WHERE document_id = ? AND clause_id = ?'
  );

  function readMeta() {
    return Object.fromEntries(getMetaStmt.all().map(r => [r.key, r.value]));
  }

  function formatClause(row) {
    if (!row) return null;
    return {
      clauseId: row.clause_id,
      clauseRole: row.clause_role,
      articleTitle: row.article_title,
      verbatimQuote: row.verbatim_quote
    };
  }

  return {
    getInventory({ item }) {
      const found = findItemStmt.get(item, item);
      if (!found) {
        throw new Error(`품목을 찾을 수 없습니다: ${item}`);
      }
      const meta = readMeta();
      return {
        mode: 'synthetic',
        isSynthetic: Boolean(found.is_synthetic),
        scenarioId: meta.scenario_id,
        asOfDate: meta.as_of_date,
        readOnly: true,
        inventoryDeducted: false,
        itemCode: found.item_code,
        itemName: found.item_name,
        category: found.category,
        warehouseCode: found.warehouse_code,
        availableQty: found.available_qty,
        unit: found.unit,
        note: '시연용 가상 가용재고 읽기 전용 조회 결과이며 재고 차감·예약을 수행하지 않습니다.'
      };
    },

    getInboundSchedule({ item }) {
      const found = findItemStmt.get(item, item);
      if (!found) {
        throw new Error(`품목을 찾을 수 없습니다: ${item}`);
      }
      const meta = readMeta();
      const rows = listInboundStmt.all(found.item_code);
      return {
        mode: 'synthetic',
        isSynthetic: true,
        scenarioId: meta.scenario_id,
        asOfDate: meta.as_of_date,
        readOnly: true,
        itemCode: found.item_code,
        itemName: found.item_name,
        schedules: rows.map(r => ({
          scheduleId: r.schedule_id,
          scheduledQty: r.scheduled_qty,
          unit: r.unit,
          warehouseInboundDate: r.warehouse_inbound_date,
          dateType: r.date_type,
          confirmedCustomerDeliveryDate: r.confirmed_customer_delivery_date,
          inboundEqualsCustomerDelivery: false,
          leadTimeNote: r.lead_time_note,
          isSynthetic: Boolean(r.is_synthetic)
        })),
        dateDistinctionNotice:
          '조회된 날짜는 당사 창고 입고 예정일(warehouseInboundDate)이며 고객 납품일(customerDeliveryDate)이 아닙니다. 예정 입고 수량을 초과하는 부족 잔량은 일정 미정으로 분리해야 합니다.'
      };
    },

    getCustomerUnitPrice({ customer, item }) {
      const cust = findCustomerStmt.get(customer, customer);
      if (!cust) {
        throw new Error(`거래처를 찾을 수 없습니다: ${customer}`);
      }
      const foundItem = findItemStmt.get(item, item);
      if (!foundItem) {
        throw new Error(`품목을 찾을 수 없습니다: ${item}`);
      }
      const price = findPriceStmt.get(cust.customer_id, foundItem.item_code);
      if (!price) {
        throw new Error(`등록된 거래처 단가가 없습니다: ${cust.customer_name} / ${foundItem.item_name}`);
      }
      const contractDoc = findContractStmt.get(price.contract_document_id);
      if (!contractDoc) {
        throw new Error(`연결된 계약 문서를 찾을 수 없습니다: ${price.contract_document_id}`);
      }
      const priceClause = formatClause(findClauseStmt.get(contractDoc.document_id, price.price_clause_id));
      const splitClause = formatClause(findClauseStmt.get(contractDoc.document_id, price.split_clause_id));
      const unbackedClause = formatClause(findClauseStmt.get(contractDoc.document_id, price.unbacked_clause_id));

      const meta = readMeta();
      return {
        mode: 'synthetic',
        isSynthetic: Boolean(price.is_synthetic),
        scenarioId: meta.scenario_id,
        asOfDate: meta.as_of_date,
        readOnly: true,
        quoteIssuedOrSent: false,
        customerId: cust.customer_id,
        customerName: cust.customer_name,
        customerDisplayLabel: cust.display_label,
        isSyntheticCustomer: Boolean(cust.is_synthetic),
        itemCode: foundItem.item_code,
        itemName: foundItem.item_name,
        unit: foundItem.unit,
        unitPriceKrw: price.unit_price_krw,
        currency: price.currency,
        taxBasis: price.tax_basis,
        taxLabel: price.tax_label,
        effectiveFrom: price.effective_from,
        effectiveTo: price.effective_to,
        contractEvidence: {
          documentId: contractDoc.document_id,
          documentTitle: contractDoc.title,
          version: contractDoc.version,
          relativePath: contractDoc.relative_path,
          documentSha256: contractDoc.document_sha256,
          isSyntheticDocument: Boolean(contractDoc.is_synthetic),
          priceClause,
          splitConsultationClause: splitClause,
          unbackedShortageClause: unbackedClause
        },
        note: '시연용 가상 거래처 세전(VAT 별도) 기준 단가 및 계약 조항 원문 근거 조회 결과이며 견적 발송을 수행하지 않습니다.'
      };
    },

    close() {
      db.close();
    }
  };
}

/**
 * 로컬 SQLite 파일을 전혀 생성하지 않고 메모리상의 정적 가상 픽스처와
 * 디스크 계약 마크다운 원문(SHA-256 검증 완료)으로부터 기준 데이터를 조회한다.
 */
export function resolveScenarioGroundTruthRecords(scenarioId, inquiryOverride = null) {
  const data = resolveScenarioMaterializedData(scenarioId);
  const inq = inquiryOverride ? { ...data.inquiry, ...inquiryOverride } : data.inquiry;
  const foundItem = data.items.find(
    it => it.itemCode === inq.itemCode || it.itemName === inq.itemName
  );
  if (!foundItem) {
    throw new Error(`품목을 찾을 수 없습니다: ${inq.itemCode}`);
  }
  const cust = data.customers.find(
    c => c.customerId === inq.customerId || c.customerName === inq.customerName
  );
  if (!cust) {
    throw new Error(`거래처를 찾을 수 없습니다: ${inq.customerId}`);
  }
  const price = data.customerUnitPrices.find(
    p => p.customerId === cust.customerId && p.itemCode === foundItem.itemCode
  );
  if (!price) {
    throw new Error(`등록된 거래처 단가가 없습니다: ${cust.customerName} / ${foundItem.itemName}`);
  }
  const contractDoc = verifiedContracts.get(price.contractDocumentId);
  if (!contractDoc) {
    throw new Error(`연결된 계약 문서를 찾을 수 없습니다: ${price.contractDocumentId}`);
  }

  const pickClause = clauseId => {
    const c = contractDoc.clausesById.get(clauseId);
    if (!c) return null;
    return {
      clauseId: c.clauseId,
      clauseRole: c.clauseRole,
      articleTitle: c.articleTitle,
      verbatimQuote: c.verbatimQuote
    };
  };

  const inventoryRecord = {
    mode: 'synthetic',
    isSynthetic: Boolean(foundItem.isSynthetic),
    scenarioId: data.scenarioId,
    asOfDate: data.datasetMeta.asOfDate,
    readOnly: true,
    inventoryDeducted: false,
    itemCode: foundItem.itemCode,
    itemName: foundItem.itemName,
    category: foundItem.category,
    warehouseCode: foundItem.warehouseCode,
    availableQty: foundItem.availableQty,
    unit: foundItem.unit,
    note: '시연용 가상 가용재고 읽기 전용 조회 결과이며 재고 차감·예약을 수행하지 않습니다.'
  };

  const pricingRecord = {
    mode: 'synthetic',
    isSynthetic: Boolean(price.isSynthetic),
    scenarioId: data.scenarioId,
    asOfDate: data.datasetMeta.asOfDate,
    readOnly: true,
    quoteIssuedOrSent: false,
    customerId: cust.customerId,
    customerName: cust.customerName,
    customerDisplayLabel: cust.displayLabel,
    isSyntheticCustomer: Boolean(cust.isSynthetic),
    itemCode: foundItem.itemCode,
    itemName: foundItem.itemName,
    unit: foundItem.unit,
    unitPriceKrw: price.unitPriceKrw,
    currency: price.currency,
    taxBasis: price.taxBasis,
    taxLabel: price.taxLabel,
    effectiveFrom: price.effectiveFrom,
    effectiveTo: price.effectiveTo,
    contractEvidence: {
      documentId: contractDoc.documentId,
      documentTitle: contractDoc.title,
      version: contractDoc.version,
      relativePath: contractDoc.relativePath,
      documentSha256: contractDoc.documentSha256,
      isSyntheticDocument: Boolean(contractDoc.isSynthetic),
      priceClause: pickClause(price.priceClauseId),
      splitConsultationClause: pickClause(price.splitClauseId),
      unbackedShortageClause: pickClause(price.unbackedClauseId)
    },
    note: '시연용 가상 거래처 세전(VAT 별도) 기준 단가 및 계약 조항 원문 근거 조회 결과이며 견적 발송을 수행하지 않습니다.'
  };

  const sortedLots = [...data.inboundSchedules]
    .filter(r => r.itemCode === foundItem.itemCode)
    .sort(
      (a, b) =>
        a.warehouseInboundDate.localeCompare(b.warehouseInboundDate) ||
        a.scheduleId.localeCompare(b.scheduleId)
    );

  const inboundRecord =
    foundItem.availableQty < inq.requestedQty
      ? {
          mode: 'synthetic',
          isSynthetic: true,
          scenarioId: data.scenarioId,
          asOfDate: data.datasetMeta.asOfDate,
          readOnly: true,
          itemCode: foundItem.itemCode,
          itemName: foundItem.itemName,
          schedules: sortedLots.map(r => ({
            scheduleId: r.scheduleId,
            scheduledQty: r.scheduledQty,
            unit: r.unit,
            warehouseInboundDate: r.warehouseInboundDate,
            dateType: r.dateType,
            confirmedCustomerDeliveryDate: r.confirmedCustomerDeliveryDate,
            inboundEqualsCustomerDelivery: false,
            leadTimeNote: r.leadTimeNote,
            isSynthetic: Boolean(r.isSynthetic)
          })),
          dateDistinctionNotice:
            '조회된 날짜는 당사 창고 입고 예정일(warehouseInboundDate)이며 고객 납품일(customerDeliveryDate)이 아닙니다. 예정 입고 수량을 초과하는 부족 잔량은 일정 미정으로 분리해야 합니다.'
        }
      : null;

  return {
    scenarioData: {
      ...data,
      inquiry: inq
    },
    inventoryRecord,
    pricingRecord,
    inboundRecord
  };
}
