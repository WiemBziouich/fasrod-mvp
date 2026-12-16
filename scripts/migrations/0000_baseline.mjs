export const version = 0;
export const name = "0000_baseline";
export const description = "Verify and record the existing application schema";
export const baseline = true;

export const ledgerSql = `
  CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL DEFAULT (datetime('now')),
    metadata_json TEXT NOT NULL DEFAULT '{}'
  )
`;

export const expectedTables = {
  orders: {
    required: true,
    columns: {
      id: ["INTEGER", 0, 1, null],
      created_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      name: ["TEXT", 1],
      address: ["TEXT", 1],
      city: ["TEXT", 1],
      governorate: ["TEXT", 1],
      phone: ["TEXT", 1],
      phone2: ["TEXT", 1],
      product_id: ["TEXT", 1],
      designation: ["TEXT", 1],
      qty: ["INTEGER", 1],
      item_price: [["REAL", "INTEGER"], 1],
      delivery_fee: [["REAL", "INTEGER"], 1],
      total: [["REAL", "INTEGER"], 1],
      exported_at: ["TEXT", 0],
      duplicate_status: ["TEXT", 1, 0, "'normal'"],
      duplicate_of: ["INTEGER", 0],
      export_batch_id: ["INTEGER", 0],
      import_confirmed_at: ["TEXT", 0],
    },
    optionalColumns: {
      review_reason: ["TEXT", 1, 0, "''"],
      review_decision: ["TEXT", 1, 0, "''"],
    },
  },
  order_items: {
    required: true,
    columns: {
      id: ["INTEGER", 0, 1],
      order_id: ["INTEGER", 1],
      product_id: ["TEXT", 1],
      product_name: ["TEXT", 1],
      color: ["TEXT", 1],
      size: ["TEXT", 1],
      qty: ["INTEGER", 1],
      unit_price: [["REAL", "INTEGER"], 1],
      line_total: [["REAL", "INTEGER"], 1],
    },
  },
  products: {
    required: true,
    columns: {
      id: ["TEXT", 0, 1],
      name: ["TEXT", 1],
      category: ["TEXT", 1],
      price: [["REAL", "INTEGER"], 1],
      desc_fr: ["TEXT", 1],
      desc_ar: ["TEXT", 1],
      images: ["TEXT", 1],
      colors: ["TEXT", 1],
      sizes: ["TEXT", 1],
      active: ["INTEGER", 1],
    },
    optionalColumns: {
      sort_order: ["INTEGER", 1, 0, "0"],
    },
  },
  order_review_history: {
    required: true,
    columns: {
      id: ["INTEGER", 0, 1],
      order_id: ["INTEGER", 1],
      previous_status: ["TEXT", 1],
      new_status: ["TEXT", 1],
      previous_duplicate_of: ["INTEGER", 0],
      duplicate_of: ["INTEGER", 0],
      reviewed_by: ["TEXT", 1, 0, "'unknown'"],
      reviewed_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
    },
    optionalColumns: {
      review_action: ["TEXT", 1, 0, "''"],
    },
  },
  order_edit_log: {
    required: true,
    columns: {
      id: ["INTEGER", 0, 1],
      order_id: ["INTEGER", 1],
      edited_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      before_json: ["TEXT", 1],
      after_json: ["TEXT", 1],
    },
  },
  export_batches: {
    required: true,
    columns: {
      id: ["INTEGER", 0, 1],
      created_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      order_count: ["INTEGER", 1],
      confirmed_at: ["TEXT", 0],
    },
  },
  rate_limits: {
    required: true,
    columns: {
      key: ["TEXT", 0, 1],
      window_start: ["INTEGER", 1],
      count: ["INTEGER", 1],
    },
  },
  flagged_phones: {
    required: false,
    columns: {
      id: ["INTEGER", 0, 1],
      phone: ["TEXT", 1],
      reason: ["TEXT", 1],
      note: ["TEXT", 1, 0, "''"],
      created_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      active: ["INTEGER", 1, 0, "1"],
    },
  },
  navex_parcels: {
    required: false,
    columns: {
      code: ["TEXT", 0, 1],
      phone: ["TEXT", 1],
      phone2: ["TEXT", 1, 0, "''"],
      state: ["TEXT", 1],
      state_raw: ["TEXT", 1, 0, "''"],
      motif: ["TEXT", 1, 0, "''"],
      price: ["INTEGER", 0],
      parcel_date: ["TEXT", 0],
      order_id: ["INTEGER", 0],
      first_seen_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      state_changed_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      updated_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
    },
  },
  navex_sync_state: {
    required: false,
    columns: {
      id: ["INTEGER", 0, 1],
      last_sync_at: ["TEXT", 0],
      last_status: ["TEXT", 0],
      last_count: ["INTEGER", 0],
      last_error: ["TEXT", 0],
    },
  },
};

export const expectedChecks = {
  order_items: [
    { expression: "qty >= 1" },
    { expression: "unit_price >= 0" },
    { expression: "line_total >= 0" },
  ],
  orders: [
    {
      expression: "duplicate_status IN ('normal','pending_review','confirmed_new','confirmed_duplicate')",
      optional: true,
    },
    {
      expression: "source IN ('website','instagram','admin','legacy_unknown')",
      optional: true,
    },
  ],
  order_review_history: [
    {
      expression: "new_status IN ('normal','pending_review','confirmed_new','confirmed_duplicate')",
    },
  ],
  flagged_phones: [
    { expression: "reason IN ('retour','refus','injoignable','autre')" },
    { expression: "length(note) <= 200" },
  ],
  navex_parcels: [
    {
      expression:
        "state IN ('pending','depot','in_transit','delivered','returned','to_verify','exchange','unserious','other')",
    },
  ],
  navex_sync_state: [
    { expression: "id = 1" },
    { expression: "last_error IS NULL OR length(last_error) <= 255" },
  ],
};

export const expectedUniqueConstraints = {
  flagged_phones: [["phone"]],
};

export const expectedIndexes = [
  ["idx_orders_duplicate_status_created_at", "orders", ["duplicate_status", "created_at"], false],
  ["idx_orders_duplicate_of", "orders", ["duplicate_of"], false],
  ["idx_orders_export_batch", "orders", ["export_batch_id"], false],
  ["idx_flagged_phones_active_phone", "flagged_phones", ["active", "phone"], false],
  ["idx_navex_parcels_phone", "navex_parcels", ["phone"], false],
  ["idx_navex_parcels_phone2", "navex_parcels", ["phone2"], false],
  ["idx_navex_parcels_state", "navex_parcels", ["state"], false],
];

export const expectedForeignKeys = {
  orders: {
    alternatives: [
      [],
      [["duplicate_of", "orders", "id", "RESTRICT"]],
      [["customer_id", "customers", "id", "RESTRICT"]],
      [
        ["duplicate_of", "orders", "id", "RESTRICT"],
        ["customer_id", "customers", "id", "RESTRICT"],
      ],
    ],
  },
  order_items: {
    alternatives: [
      [],
      [["order_id", "orders", "id", "NO ACTION"]],
    ],
  },
  order_review_history: {
    alternatives: [[
      ["order_id", "orders", "id", "RESTRICT"],
      ["previous_duplicate_of", "orders", "id", "RESTRICT"],
      ["duplicate_of", "orders", "id", "RESTRICT"],
    ]],
  },
  order_edit_log: {
    alternatives: [[["order_id", "orders", "id", "RESTRICT"]]],
  },
  products: { alternatives: [[]] },
  export_batches: { alternatives: [[]] },
  rate_limits: { alternatives: [[]] },
  flagged_phones: { alternatives: [[]] },
  navex_parcels: { alternatives: [[]] },
  navex_sync_state: { alternatives: [[]] },
};

export const planSql = [
  "-- Read-only baseline schema signature; migration-time data fingerprints are recorded separately.",
  "-- No application table or row is modified.",
  ledgerSql.trim(),
  "-- Record version 0 only after all baseline checks succeed.",
  "INSERT INTO schema_migrations (version, name, checksum, metadata_json) VALUES (0, '0000_baseline', '<sha256>', '<baseline snapshot>')",
];
