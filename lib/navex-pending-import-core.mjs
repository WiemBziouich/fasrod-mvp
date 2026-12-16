function invalid(reason) {
  return { valid: false, reason };
}

function mapVerifiedPendingFields(record, code) {
  let designation = null;
  if (record.designation != null) {
    if (typeof record.designation !== "string") {
      return invalid("invalid_designation");
    }
    designation = record.designation.trim() || null;
  }

  const warnings = [];
  if (record.prix != null) {
    if (
      typeof record.prix !== "number" ||
      !Number.isFinite(record.prix) ||
      record.prix < 0
    ) {
      return invalid("invalid_price");
    }
    warnings.push("price_unit_unverified");
  }

  return {
    valid: true,
    warnings,
    shipment: {
      code,
      designation,
      priceMillimes: null,
      phone: null,
      phone2: null,
      parcelDate: null,
    },
  };
}

function normalizePendingRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return invalid("invalid_record");
  }
  if (typeof record.code_barre !== "string") {
    return invalid("invalid_code");
  }
  const code = record.code_barre.trim();
  if (!code) return invalid("invalid_code");
  return mapVerifiedPendingFields(record, code);
}

function validatePendingResponse(payload) {
  if (
    !payload ||
    typeof payload !== "object" ||
    payload.status !== 1 ||
    !Number.isSafeInteger(payload.total) ||
    payload.total < 0 ||
    !Array.isArray(payload.colis)
  ) {
    throw new Error("navex_bad_response");
  }
}

const MAX_RECORDS_PER_BATCH = 50;

function shipmentStatements(shipment, now) {
  return [
    {
      sql: `
        INSERT INTO navex_shipments (
          code, designation, price_millimes, phone, phone2, parcel_date,
          pending_first_seen_at, pending_last_seen_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(code) DO NOTHING
        RETURNING code
      `,
      args: [
        shipment.code,
        shipment.designation,
        shipment.priceMillimes,
        shipment.phone,
        shipment.phone2,
        shipment.parcelDate,
        now,
        now,
      ],
    },
    {
      sql: `
        UPDATE navex_shipments
        SET designation = COALESCE(?, designation),
            price_millimes = COALESCE(?, price_millimes),
            phone = CASE
              WHEN phone IS NULL OR trim(phone) = ''
              THEN COALESCE(?, phone)
              ELSE phone
            END,
            phone2 = CASE
              WHEN phone2 IS NULL OR trim(phone2) = ''
              THEN COALESCE(?, phone2)
              ELSE phone2
            END,
            parcel_date = COALESCE(?, parcel_date),
            pending_first_seen_at = COALESCE(pending_first_seen_at, ?),
            pending_last_seen_at = ?,
            updated_at = CASE
              WHEN (? IS NOT NULL AND designation IS NOT ?)
                OR (? IS NOT NULL AND price_millimes IS NOT ?)
                OR ((phone IS NULL OR trim(phone) = '') AND ? IS NOT NULL)
                OR ((phone2 IS NULL OR trim(phone2) = '') AND ? IS NOT NULL)
                OR (? IS NOT NULL AND parcel_date IS NOT ?)
                OR pending_first_seen_at IS NOT ?
                OR pending_last_seen_at IS NOT ?
              THEN ?
              ELSE updated_at
            END
        WHERE code = ?
      `,
      args: [
        shipment.designation,
        shipment.priceMillimes,
        shipment.phone,
        shipment.phone2,
        shipment.parcelDate,
        now,
        now,
        shipment.designation,
        shipment.designation,
        shipment.priceMillimes,
        shipment.priceMillimes,
        shipment.phone,
        shipment.phone2,
        shipment.parcelDate,
        shipment.parcelDate,
        now,
        now,
        now,
        shipment.code,
      ],
    },
  ];
}

function batchFailure(batchNumber, batchCount, batchRecords) {
  const firstRecord = batchRecords[0].index + 1;
  const lastRecord = batchRecords[batchRecords.length - 1].index + 1;
  const error = new Error(
    `navex_import_batch_failed: batch ${batchNumber} of ${batchCount} failed (response records ${firstRecord}-${lastRecord}); this batch was rolled back, earlier batches may have committed, and later batches were not attempted.`
  );
  error.code = "navex_import_batch_failed";
  error.batchNumber = batchNumber;
  error.batchCount = batchCount;
  error.firstResponseRecord = firstRecord;
  error.lastResponseRecord = lastRecord;
  return error;
}

export async function importPendingShipmentsWithDb(
  database,
  payload,
  options = {}
) {
  validatePendingResponse(payload);
  const nowValue = options.now ?? new Date();
  if (!(nowValue instanceof Date) || !Number.isFinite(nowValue.getTime())) {
    throw new Error("navex_import_invalid_options");
  }
  const now = nowValue.toISOString();
  const seenCodes = new Set();
  const records = new Array(payload.colis.length);
  const pendingRecords = [];
  let imported = 0;
  let alreadyExisted = 0;
  let rejected = 0;

  for (let index = 0; index < payload.colis.length; index += 1) {
    const normalized = normalizePendingRecord(payload.colis[index]);
    if (!normalized.valid) {
      rejected += 1;
      records[index] = { index, status: "rejected", reason: normalized.reason };
      continue;
    }

    const { shipment } = normalized;
    if (seenCodes.has(shipment.code)) {
      alreadyExisted += 1;
      records[index] = {
        index,
        code: shipment.code,
        status: "already_existed",
        reason: "duplicate_code_in_response",
        ...(normalized.warnings.length ? { warnings: normalized.warnings } : {}),
      };
      continue;
    }

    seenCodes.add(shipment.code);
    pendingRecords.push({ index, shipment, warnings: normalized.warnings });
  }

  const batchCount = Math.ceil(pendingRecords.length / MAX_RECORDS_PER_BATCH);
  for (
    let batchOffset = 0;
    batchOffset < pendingRecords.length;
    batchOffset += MAX_RECORDS_PER_BATCH
  ) {
    const batchRecords = pendingRecords.slice(
      batchOffset,
      batchOffset + MAX_RECORDS_PER_BATCH
    );
    const statements = batchRecords.flatMap(({ shipment }) =>
      shipmentStatements(shipment, now)
    );
    let results;
    try {
      results = await database.batch(statements, "write");
      if (!Array.isArray(results) || results.length !== statements.length) {
        throw new Error("unexpected_batch_result");
      }
    } catch {
      throw batchFailure(
        Math.floor(batchOffset / MAX_RECORDS_PER_BATCH) + 1,
        batchCount,
        batchRecords
      );
    }

    for (let index = 0; index < batchRecords.length; index += 1) {
      const { index: responseIndex, shipment, warnings } = batchRecords[index];
      const wasInserted = (results[index * 2]?.rows?.length ?? 0) > 0;
      const status = wasInserted ? "imported" : "already_existed";
      if (wasInserted) imported += 1;
      else alreadyExisted += 1;
      records[responseIndex] = {
        index: responseIndex,
        code: shipment.code,
        status,
        ...(warnings.length ? { warnings } : {}),
      };
    }
  }

  return {
    received: payload.colis.length,
    declaredTotal: payload.total,
    totalMismatch: payload.total !== payload.colis.length,
    imported,
    alreadyExisted,
    rejected,
    records,
  };
}
