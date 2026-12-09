export const version = 1;
export const name = "0001_central_order_foundation";
export const description = "Add central order identity and activity schema";
export const baseline = false;

export const tables = [
  {
    name: "customers",
    sql: `
      CREATE TABLE customers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `,
    columns: {
      id: ["INTEGER", 0, 1],
      display_name: ["TEXT", 1],
      created_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      updated_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
    },
    checks: ["length(trim(display_name)) > 0"],
    uniqueConstraints: [],
  },
  {
    name: "customer_phones",
    sql: `
      CREATE TABLE customer_phones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
        phone TEXT NOT NULL CHECK (length(trim(phone)) > 0),
        normalized_phone TEXT NOT NULL
          CHECK (length(trim(normalized_phone)) > 0),
        label TEXT NOT NULL DEFAULT 'other'
          CHECK (label IN ('primary', 'secondary', 'other')),
        is_verified INTEGER NOT NULL DEFAULT 0
          CHECK (is_verified IN (0, 1)),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (customer_id, normalized_phone)
      )
    `,
    columns: {
      id: ["INTEGER", 0, 1],
      customer_id: ["INTEGER", 1],
      phone: ["TEXT", 1],
      normalized_phone: ["TEXT", 1],
      label: ["TEXT", 1, 0, "'other'"],
      is_verified: ["INTEGER", 1, 0, "0"],
      created_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
    },
    foreignKeys: [["customer_id", "customers", "id", "RESTRICT"]],
    checks: [
      "length(trim(phone)) > 0",
      "length(trim(normalized_phone)) > 0",
      "label IN ('primary', 'secondary', 'other')",
      "is_verified IN (0, 1)",
    ],
    uniqueConstraints: [["customer_id", "normalized_phone"]],
  },
  {
    name: "order_activity",
    sql: `
      CREATE TABLE order_activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        event_type TEXT NOT NULL CHECK (length(trim(event_type)) > 0),
        actor_type TEXT NOT NULL
          CHECK (actor_type IN ('system', 'staff', 'legacy')),
        staff_identifier TEXT
          CHECK (
            staff_identifier IS NULL
            OR length(trim(staff_identifier)) > 0
          ),
        details_json TEXT NOT NULL DEFAULT '{}'
          CHECK (json_valid(details_json)),
        occurred_at TEXT NOT NULL DEFAULT (datetime('now')),
        legacy_source TEXT,
        legacy_id TEXT,
        CHECK (
          (legacy_source IS NULL AND legacy_id IS NULL)
          OR (legacy_source IS NOT NULL AND legacy_id IS NOT NULL)
        ),
        UNIQUE (legacy_source, legacy_id)
      )
    `,
    columns: {
      id: ["INTEGER", 0, 1],
      order_id: ["INTEGER", 1],
      event_type: ["TEXT", 1],
      actor_type: ["TEXT", 1],
      staff_identifier: ["TEXT", 0],
      details_json: ["TEXT", 1, 0, "'{}'"],
      occurred_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      legacy_source: ["TEXT", 0],
      legacy_id: ["TEXT", 0],
    },
    foreignKeys: [["order_id", "orders", "id", "RESTRICT"]],
    checks: [
      "length(trim(event_type)) > 0",
      "actor_type IN ('system', 'staff', 'legacy')",
      "staff_identifier IS NULL OR length(trim(staff_identifier)) > 0",
      "json_valid(details_json)",
      "(legacy_source IS NULL AND legacy_id IS NULL) OR (legacy_source IS NOT NULL AND legacy_id IS NOT NULL)",
    ],
    uniqueConstraints: [["legacy_source", "legacy_id"]],
  },
];

export const columns = [
  {
    table: "orders",
    name: "customer_id",
    sql: "ALTER TABLE orders ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE RESTRICT",
    expected: ["INTEGER", 0, 0],
    foreignKey: ["customers", "id", "RESTRICT"],
  },
  {
    table: "orders",
    name: "source",
    sql: "ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy_unknown' CHECK (source IN ('website', 'instagram', 'admin', 'legacy_unknown'))",
    expected: ["TEXT", 1, 0, "'legacy_unknown'"],
    checkExpression: "source IN ('website', 'instagram', 'admin', 'legacy_unknown')",
  },
];

export const indexes = [
  {
    name: "idx_customer_phones_normalized_phone",
    table: "customer_phones",
    columns: ["normalized_phone"],
    unique: false,
  },
  {
    name: "idx_order_activity_order_occurred_at",
    table: "order_activity",
    columns: ["order_id", "occurred_at"],
    unique: false,
  },
  {
    name: "idx_orders_customer_id",
    table: "orders",
    columns: ["customer_id"],
    unique: false,
  },
];

export const planSql = [
  ...tables.map((table) => table.sql.trim()),
  ...columns.map((column) => column.sql),
  ...indexes.map(
    (index) =>
      `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${index.name} ON ${index.table} (${index.columns.join(", ")})`
  ),
  "INSERT INTO schema_migrations (version, name, checksum) VALUES (1, '0001_central_order_foundation', '<sha256>')",
];
