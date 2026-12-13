export const version = 3;
export const name = "0003_navex_shipment_tracking";
export const description = "Add canonical Navex shipments, events, and order associations";
export const baseline = false;

export const tables = [
  {
    name: "navex_shipments",
    sql: `
      CREATE TABLE navex_shipments (
        code TEXT NOT NULL PRIMARY KEY CHECK (length(trim(code)) > 0),
        designation TEXT,
        price_millimes INTEGER,
        phone TEXT,
        phone2 TEXT,
        parcel_date TEXT,
        provider_status_code INTEGER,
        provider_status_label TEXT,
        provider_status_at TEXT,
        last_synced_at TEXT,
        legacy_state TEXT,
        legacy_state_raw TEXT,
        legacy_state_changed_at TEXT,
        legacy_order_id INTEGER,
        motif TEXT,
        pending_first_seen_at TEXT,
        pending_last_seen_at TEXT,
        last_tracking_at TEXT,
        last_history_at TEXT,
        sync_generation INTEGER NOT NULL DEFAULT 0 CHECK (sync_generation >= 0),
        first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `,
    columns: {
      code: ["TEXT", 1, 1],
      designation: ["TEXT", 0],
      price_millimes: ["INTEGER", 0],
      phone: ["TEXT", 0],
      phone2: ["TEXT", 0],
      parcel_date: ["TEXT", 0],
      provider_status_code: ["INTEGER", 0],
      provider_status_label: ["TEXT", 0],
      provider_status_at: ["TEXT", 0],
      last_synced_at: ["TEXT", 0],
      legacy_state: ["TEXT", 0],
      legacy_state_raw: ["TEXT", 0],
      legacy_state_changed_at: ["TEXT", 0],
      legacy_order_id: ["INTEGER", 0],
      motif: ["TEXT", 0],
      pending_first_seen_at: ["TEXT", 0],
      pending_last_seen_at: ["TEXT", 0],
      last_tracking_at: ["TEXT", 0],
      last_history_at: ["TEXT", 0],
      sync_generation: ["INTEGER", 1, 0, "0"],
      first_seen_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      created_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      updated_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
    },
    checks: ["length(trim(code)) > 0", "sync_generation >= 0"],
    uniqueConstraints: [],
    foreignKeys: [],
  },
  {
    name: "navex_shipment_events",
    sql: `
      CREATE TABLE navex_shipment_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        shipment_code TEXT NOT NULL
          REFERENCES navex_shipments(code) ON DELETE RESTRICT,
        dedupe_key TEXT NOT NULL CHECK (length(trim(dedupe_key)) > 0),
        occurred_at TEXT,
        provider_status_code INTEGER,
        provider_status_label TEXT,
        motif_category TEXT CHECK (
          motif_category IS NULL OR motif_category IN (
            'disponible_demain',
            'non_disponible',
            'non_conforme',
            'verifier_expediteur',
            'non_serieux',
            'autre'
          )
        ),
        recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (shipment_code, dedupe_key)
      )
    `,
    columns: {
      id: ["INTEGER", 0, 1],
      shipment_code: ["TEXT", 1],
      dedupe_key: ["TEXT", 1],
      occurred_at: ["TEXT", 0],
      provider_status_code: ["INTEGER", 0],
      provider_status_label: ["TEXT", 0],
      motif_category: ["TEXT", 0],
      recorded_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
    },
    checks: [
      "length(trim(dedupe_key)) > 0",
      "motif_category IS NULL OR motif_category IN ('disponible_demain', 'non_disponible', 'non_conforme', 'verifier_expediteur', 'non_serieux', 'autre')",
    ],
    uniqueConstraints: [["shipment_code", "dedupe_key"]],
    foreignKeys: [["shipment_code", "navex_shipments", "code", "RESTRICT"]],
  },
  {
    name: "navex_order_shipment_associations",
    sql: `
      CREATE TABLE navex_order_shipment_associations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL
          REFERENCES orders(id) ON DELETE RESTRICT,
        shipment_code TEXT NOT NULL
          REFERENCES navex_shipments(code) ON DELETE RESTRICT,
        association_status TEXT NOT NULL DEFAULT 'candidate'
          CHECK (association_status IN ('candidate', 'confirmed', 'rejected', 'closed')),
        associated_at TEXT NOT NULL DEFAULT (datetime('now')),
        associated_by TEXT NOT NULL CHECK (length(trim(associated_by)) > 0),
        association_reason TEXT NOT NULL
          CHECK (length(trim(association_reason)) > 0),
        closed_at TEXT,
        closed_by TEXT,
        closure_reason TEXT,
        CHECK (
          (association_status IN ('candidate', 'confirmed', 'rejected')
            AND closed_at IS NULL
            AND closed_by IS NULL AND closure_reason IS NULL)
          OR
          (association_status = 'closed' AND closed_at IS NOT NULL
            AND closed_by IS NOT NULL
            AND length(trim(closed_by)) > 0
            AND closure_reason IS NOT NULL
            AND length(trim(closure_reason)) > 0)
        )
      )
    `,
    columns: {
      id: ["INTEGER", 0, 1],
      order_id: ["INTEGER", 1],
      shipment_code: ["TEXT", 1],
      association_status: ["TEXT", 1, 0, "'candidate'"],
      associated_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      associated_by: ["TEXT", 1],
      association_reason: ["TEXT", 1],
      closed_at: ["TEXT", 0],
      closed_by: ["TEXT", 0],
      closure_reason: ["TEXT", 0],
    },
    checks: [
      "association_status IN ('candidate', 'confirmed', 'rejected', 'closed')",
      "length(trim(associated_by)) > 0",
      "length(trim(association_reason)) > 0",
      "(association_status IN ('candidate', 'confirmed', 'rejected') AND closed_at IS NULL AND closed_by IS NULL AND closure_reason IS NULL) OR (association_status = 'closed' AND closed_at IS NOT NULL AND closed_by IS NOT NULL AND length(trim(closed_by)) > 0 AND closure_reason IS NOT NULL AND length(trim(closure_reason)) > 0)",
    ],
    uniqueConstraints: [],
    partialUniqueConstraints: [["order_id"], ["shipment_code"]],
    foreignKeys: [
      ["order_id", "orders", "id", "RESTRICT"],
      ["shipment_code", "navex_shipments", "code", "RESTRICT"],
    ],
  },
];

export const indexes = [
  {
    name: "idx_navex_shipment_events_code_occurred",
    table: "navex_shipment_events",
    columns: ["shipment_code", "occurred_at"],
    unique: false,
    sql: "CREATE INDEX idx_navex_shipment_events_code_occurred ON navex_shipment_events (shipment_code, occurred_at)",
  },
  {
    name: "idx_navex_order_shipment_history_order",
    table: "navex_order_shipment_associations",
    columns: ["order_id", "associated_at"],
    unique: false,
    sql: "CREATE INDEX idx_navex_order_shipment_history_order ON navex_order_shipment_associations (order_id, associated_at)",
  },
  {
    name: "idx_navex_order_shipment_code_status",
    table: "navex_order_shipment_associations",
    columns: ["shipment_code", "association_status"],
    unique: false,
    sql: "CREATE INDEX idx_navex_order_shipment_code_status ON navex_order_shipment_associations (shipment_code, association_status)",
  },
  {
    name: "idx_navex_order_shipment_status_order",
    table: "navex_order_shipment_associations",
    columns: ["association_status", "order_id"],
    unique: false,
    sql: "CREATE INDEX idx_navex_order_shipment_status_order ON navex_order_shipment_associations (association_status, order_id)",
  },
  {
    name: "uq_navex_active_shipment_per_order",
    table: "navex_order_shipment_associations",
    columns: ["order_id"],
    unique: true,
    where: "association_status = 'confirmed'",
    sql: "CREATE UNIQUE INDEX uq_navex_active_shipment_per_order ON navex_order_shipment_associations (order_id) WHERE association_status = 'confirmed'",
  },
  {
    name: "uq_navex_active_order_per_shipment",
    table: "navex_order_shipment_associations",
    columns: ["shipment_code"],
    unique: true,
    where: "association_status = 'confirmed'",
    sql: "CREATE UNIQUE INDEX uq_navex_active_order_per_shipment ON navex_order_shipment_associations (shipment_code) WHERE association_status = 'confirmed'",
  },
  {
    name: "idx_navex_shipments_status_code",
    table: "navex_shipments",
    columns: ["provider_status_code"],
    unique: false,
    sql: "CREATE INDEX idx_navex_shipments_status_code ON navex_shipments (provider_status_code)",
  },
  {
    name: "idx_navex_shipments_last_synced_at",
    table: "navex_shipments",
    columns: ["last_synced_at"],
    unique: false,
    sql: "CREATE INDEX idx_navex_shipments_last_synced_at ON navex_shipments (last_synced_at)",
  },
];

export const triggers = [
  {
    name: "navex_shipment_events_prevent_update",
    table: "navex_shipment_events",
    sql: `
      CREATE TRIGGER navex_shipment_events_prevent_update
      BEFORE UPDATE ON navex_shipment_events
      BEGIN
        SELECT RAISE(ABORT, 'navex_shipment_events is append-only');
      END
    `,
  },
  {
    name: "navex_shipment_events_prevent_delete",
    table: "navex_shipment_events",
    sql: `
      CREATE TRIGGER navex_shipment_events_prevent_delete
      BEFORE DELETE ON navex_shipment_events
      BEGIN
        SELECT RAISE(ABORT, 'navex_shipment_events is append-only');
      END
    `,
  },
];

export const backfillLegacySql = `
  INSERT INTO navex_shipments (
    code, phone, phone2, price_millimes, parcel_date, legacy_state, legacy_state_raw,
    legacy_state_changed_at, legacy_order_id, motif, first_seen_at,
    created_at, updated_at
  )
  SELECT
    code, phone, phone2,
    price * 1000, -- Legacy price is whole dinars; convert to millimes.
    parcel_date, state, state_raw,
    state_changed_at, order_id, motif, first_seen_at,
    first_seen_at, updated_at
  FROM navex_parcels
  WHERE 1
  ON CONFLICT(code) DO UPDATE SET
    phone = COALESCE(navex_shipments.phone, excluded.phone),
    phone2 = COALESCE(NULLIF(navex_shipments.phone2, ''), excluded.phone2),
    price_millimes = COALESCE(
      navex_shipments.price_millimes,
      excluded.price_millimes
    ),
    parcel_date = COALESCE(navex_shipments.parcel_date, excluded.parcel_date),
    legacy_state = COALESCE(navex_shipments.legacy_state, excluded.legacy_state),
    legacy_state_raw = COALESCE(
      NULLIF(navex_shipments.legacy_state_raw, ''),
      excluded.legacy_state_raw
    ),
    legacy_state_changed_at = COALESCE(
      navex_shipments.legacy_state_changed_at,
      excluded.legacy_state_changed_at
    ),
    legacy_order_id = COALESCE(
      navex_shipments.legacy_order_id,
      excluded.legacy_order_id
    ),
    motif = COALESCE(NULLIF(navex_shipments.motif, ''), excluded.motif)
`;

export async function getLegacySourceCount(db) {
  const result = await db.execute(`
    SELECT COUNT(*) AS row_count, COUNT(DISTINCT code) AS distinct_codes
    FROM navex_parcels
  `);
  const sourceCount = Number(result.rows[0]?.row_count ?? -1);
  const distinctCodes = Number(result.rows[0]?.distinct_codes ?? -1);
  if (sourceCount !== distinctCodes) {
    throw new Error(
      `Legacy Navex parcels contain duplicate or NULL codes; refusing backfill (${sourceCount} rows, ${distinctCodes} distinct codes).`
    );
  }
  return sourceCount;
}

export async function assertLegacyBackfillCoverage(db, expectedSourceCount) {
  const result = await db.execute(`
    SELECT
      COUNT(*) AS source_count,
      COUNT(shipment.code) AS matched_count
    FROM navex_parcels AS legacy
    LEFT JOIN navex_shipments AS shipment ON shipment.code = legacy.code
  `);
  const sourceCount = Number(result.rows[0]?.source_count ?? -1);
  const matchedCount = Number(result.rows[0]?.matched_count ?? -1);
  if (sourceCount !== expectedSourceCount || matchedCount !== expectedSourceCount) {
    throw new Error(
      `Legacy Navex backfill coverage mismatch: expected ${expectedSourceCount} source rows and matches; found ${sourceCount} and ${matchedCount}.`
    );
  }
}

export const planSql = [
  ...tables.map((table) => table.sql.trim()),
  ...indexes.map((index) => index.sql),
  ...triggers.map((trigger) => trigger.sql.trim()),
  backfillLegacySql.trim(),
  "INSERT INTO schema_migrations (version, name, checksum, metadata_json) VALUES (3, '0003_navex_shipment_tracking', '<sha256>', '<preservation evidence>')",
];
