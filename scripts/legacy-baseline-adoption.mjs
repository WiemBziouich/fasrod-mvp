export const LEGACY_BASELINE_ADOPTION = {
  missingSchemaErrors: new Set([
    "orders.export_batch_id: missing column",
    "orders.import_confirmed_at: missing column",
    "order_review_history.reviewed_by: missing column",
    "table order_edit_log: missing required table",
    "table export_batches: missing required table",
    "table rate_limits: missing required table",
    "index idx_orders_export_batch: missing on orders",
  ]),
  additionalColumns: {
    products: ["created_at", "updated_at"],
  },
  additionalIndexes: ["idx_order_items_order_id"],
  operations: [
    {
      kind: "column",
      table: "orders",
      name: "export_batch_id",
      sql: "ALTER TABLE orders ADD COLUMN export_batch_id INTEGER",
    },
    {
      kind: "column",
      table: "orders",
      name: "import_confirmed_at",
      sql: "ALTER TABLE orders ADD COLUMN import_confirmed_at TEXT",
    },
    {
      kind: "column",
      table: "order_review_history",
      name: "reviewed_by",
      sql: "ALTER TABLE order_review_history ADD COLUMN reviewed_by TEXT NOT NULL DEFAULT 'unknown'",
    },
    {
      kind: "table",
      name: "export_batches",
      sql: `
        CREATE TABLE export_batches (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          order_count INTEGER NOT NULL,
          confirmed_at TEXT
        )
      `,
    },
    {
      kind: "table",
      name: "order_edit_log",
      sql: `
        CREATE TABLE order_edit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
          edited_at TEXT NOT NULL DEFAULT (datetime('now')),
          before_json TEXT NOT NULL,
          after_json TEXT NOT NULL
        )
      `,
    },
    {
      kind: "table",
      name: "rate_limits",
      sql: `
        CREATE TABLE rate_limits (
          key TEXT PRIMARY KEY,
          window_start INTEGER NOT NULL,
          count INTEGER NOT NULL
        )
      `,
    },
    {
      kind: "index",
      table: "orders",
      name: "idx_orders_export_batch",
      sql: "CREATE INDEX idx_orders_export_batch ON orders(export_batch_id)",
    },
  ],
};
