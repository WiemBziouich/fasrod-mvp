import { createClient } from "@libsql/client";
import { expectedTables } from "../../scripts/migrations/0000_baseline.mjs";

export async function initializeSyntheticBaseline(database, {
  omitTable = null,
  incompatible = false,
  includeOptional = true,
  includeReviewColumns = true,
  includeSortOrder = true,
  includePromo = false,
  includeUnknownOrderParcels = false,
  duplicateStatusCheck = "absent",
  historyCheck = true,
  flaggedPhoneUnique = true,
  unexpectedRequiredColumn = false,
  orderItemsForeignKey = false,
  orderItemsChecks = "valid",
} = {}) {
  const statusCheck = duplicateStatusCheck === "valid"
    ? " CHECK (duplicate_status IN ('normal', 'pending_review', 'confirmed_new', 'confirmed_duplicate'))"
    : duplicateStatusCheck === "invalid"
      ? " CHECK (duplicate_status IN ('normal'))"
      : "";
  const optionalReviewColumns = [
    ...(includeReviewColumns
      ? ["review_reason TEXT NOT NULL DEFAULT ''", "review_decision TEXT NOT NULL DEFAULT ''"]
      : []),
    ...(unexpectedRequiredColumn ? ["external_required TEXT NOT NULL"] : []),
  ].join(", ");
  const optionalSortOrder = includeSortOrder
    ? ", sort_order INTEGER NOT NULL DEFAULT 0"
    : "";
  const optionalPromo = includePromo
    ? ", is_promo INTEGER NOT NULL DEFAULT 0"
    : "";
  const optionalReviewAction = includeReviewColumns
    ? ", review_action TEXT NOT NULL DEFAULT ''"
    : "";
  const orderItemChecks = {
    valid: {
      qty: " CHECK (qty >= 1)",
      unitPrice: " CHECK (unit_price >= 0)",
      lineTotal: " CHECK (line_total >= 0)",
      extra: "",
    },
    missing: {
      qty: " CHECK (qty >= 1)",
      unitPrice: "",
      lineTotal: " CHECK (line_total >= 0)",
      extra: "",
    },
    extra: {
      qty: " CHECK (qty >= 1)",
      unitPrice: " CHECK (unit_price >= 0)",
      lineTotal: " CHECK (line_total >= 0)",
      extra: ", CHECK (qty < 1000)",
    },
  }[orderItemsChecks];
  const historyStatusCheck = historyCheck
    ? "CHECK (new_status IN ('normal', 'pending_review', 'confirmed_new', 'confirmed_duplicate'))"
    : "";
  const statements = {
    orders: `
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        name ${incompatible ? "INTEGER" : "TEXT"} NOT NULL,
        address TEXT NOT NULL, city TEXT NOT NULL, governorate TEXT NOT NULL,
        phone TEXT NOT NULL, phone2 TEXT NOT NULL, product_id TEXT NOT NULL,
        designation TEXT NOT NULL, qty INTEGER NOT NULL, item_price REAL NOT NULL,
        delivery_fee REAL NOT NULL, total REAL NOT NULL, exported_at TEXT,
        duplicate_status TEXT NOT NULL DEFAULT 'normal'${statusCheck},
        duplicate_of INTEGER, export_batch_id INTEGER, import_confirmed_at TEXT${optionalReviewColumns
          ? `, ${optionalReviewColumns}`
          : ""}
      )
    `,
    order_items: `
      CREATE TABLE order_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL${orderItemsForeignKey ? " REFERENCES orders(id)" : ""},
        product_id TEXT NOT NULL, product_name TEXT NOT NULL, color TEXT NOT NULL,
        size TEXT NOT NULL, qty INTEGER NOT NULL${orderItemChecks.qty},
        unit_price REAL NOT NULL${orderItemChecks.unitPrice},
        line_total REAL NOT NULL${orderItemChecks.lineTotal}${orderItemChecks.extra}
      )
    `,
    products: `
      CREATE TABLE products (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL,
        price REAL NOT NULL, desc_fr TEXT NOT NULL, desc_ar TEXT NOT NULL,
        images TEXT NOT NULL, colors TEXT NOT NULL, sizes TEXT NOT NULL,
        active INTEGER NOT NULL${optionalSortOrder}${optionalPromo}
      )
    `,
    order_review_history: `
      CREATE TABLE order_review_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        previous_status TEXT NOT NULL,
        new_status TEXT NOT NULL${historyStatusCheck ? ` ${historyStatusCheck}` : ""},
        previous_duplicate_of INTEGER REFERENCES orders(id) ON DELETE RESTRICT,
        duplicate_of INTEGER REFERENCES orders(id) ON DELETE RESTRICT,
        reviewed_by TEXT NOT NULL DEFAULT 'unknown',
        reviewed_at TEXT NOT NULL DEFAULT (datetime('now'))${optionalReviewAction}
      )
    `,
    order_edit_log: `
      CREATE TABLE order_edit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
        edited_at TEXT NOT NULL DEFAULT (datetime('now')),
        before_json TEXT NOT NULL, after_json TEXT NOT NULL
      )
    `,
    export_batches: `
      CREATE TABLE export_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        order_count INTEGER NOT NULL, confirmed_at TEXT
      )
    `,
    rate_limits: `
      CREATE TABLE rate_limits (
        key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL
      )
    `,
    flagged_phones: `
      CREATE TABLE flagged_phones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        phone TEXT NOT NULL${flaggedPhoneUnique ? " UNIQUE" : ""},
        reason TEXT NOT NULL CHECK (reason IN ('retour', 'refus', 'injoignable', 'autre')),
        note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 200),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        active INTEGER NOT NULL DEFAULT 1
      )
    `,
    navex_parcels: `
      CREATE TABLE navex_parcels (
        code TEXT PRIMARY KEY, phone TEXT NOT NULL,
        phone2 TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL CHECK (state IN ('pending', 'depot', 'in_transit', 'delivered', 'returned', 'to_verify', 'exchange', 'unserious', 'other')),
        state_raw TEXT NOT NULL DEFAULT '', motif TEXT NOT NULL DEFAULT '',
        price INTEGER, parcel_date TEXT, order_id INTEGER,
        first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        state_changed_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `,
    navex_sync_state: `
      CREATE TABLE navex_sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_sync_at TEXT, last_status TEXT, last_count INTEGER,
        last_error TEXT CHECK (last_error IS NULL OR length(last_error) <= 255)
      )
    `,
  };
  for (const [table, sql] of Object.entries(statements)) {
    if (table === omitTable) continue;
    if (!includeOptional && !expectedTables[table]?.required) continue;
    await database.execute(sql);
  }
  if (includeUnknownOrderParcels) {
    await database.execute(`
      CREATE TABLE order_parcels (
        parcel_key TEXT PRIMARY KEY,
        payload BLOB NOT NULL
      )
    `);
    await database.execute(
      "INSERT INTO order_parcels (parcel_key, payload) VALUES ('synthetic', x'01')"
    );
  }
  const orderInsertColumns = unexpectedRequiredColumn
    ? ", external_required"
    : "";
  const orderInsertValues = unexpectedRequiredColumn ? ", ?" : "";
  for (const [sql, args] of [
    [
      `INSERT INTO orders (
        id, created_at, name, address, city, governorate, phone, phone2,
        product_id, designation, qty, item_price, delivery_fee, total, exported_at${orderInsertColumns}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${orderInsertValues})`,
      [
        31, "2026-01-02 03:04:05", "Synthetic", "Address", "City", "State",
        "11112222", "33334444", "prod-1", "Item", 1, 15, 8, 23, null,
        ...(unexpectedRequiredColumn ? ["synthetic"] : []),
      ],
    ],
    [
      `INSERT INTO order_items (
        id, order_id, product_id, product_name, color, size, qty, unit_price, line_total
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [41, 31, "prod-1", "Synthetic product", "Blue", "M", 1, 15, 15],
    ],
  ]) {
    if (!omitTable || !["orders", "order_items"].some((name) => sql.includes(name))) {
      await database.execute({ sql, args });
    }
  }
  for (const [name, table, columns] of [
    ["idx_orders_duplicate_status_created_at", "orders", "duplicate_status, created_at"],
    ["idx_orders_duplicate_of", "orders", "duplicate_of"],
    ["idx_orders_export_batch", "orders", "export_batch_id"],
  ]) {
    await database.execute(`CREATE INDEX ${name} ON ${table} (${columns})`);
  }
  if (includeOptional) {
    await database.execute(
      "CREATE INDEX idx_flagged_phones_active_phone ON flagged_phones (active, phone)"
    );
    await database.execute("CREATE INDEX idx_navex_parcels_phone ON navex_parcels (phone)");
    await database.execute("CREATE INDEX idx_navex_parcels_phone2 ON navex_parcels (phone2)");
    await database.execute("CREATE INDEX idx_navex_parcels_state ON navex_parcels (state)");
  }
  return database;
}

export async function createSyntheticDatabase(t, options = {}) {
  const database = createClient({ url: "file::memory:", intMode: "bigint" });
  await initializeSyntheticBaseline(database, options);
  t.after(async () => {
    await database.close();
  });
  return database;
}
