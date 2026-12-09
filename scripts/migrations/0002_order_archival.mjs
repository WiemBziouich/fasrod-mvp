export const version = 2;
export const name = "0002_order_archival";
export const description = "Add a nullable order archival timestamp";
export const baseline = false;

export const column = {
  table: "orders",
  name: "archived_at",
  sql: "ALTER TABLE orders ADD COLUMN archived_at TEXT",
};

export const index = {
  name: "idx_orders_archived_at",
  table: "orders",
  columns: ["archived_at"],
  unique: false,
};

export const planSql = [
  column.sql,
  "CREATE INDEX idx_orders_archived_at ON orders (archived_at)",
  "INSERT INTO schema_migrations (version, name, checksum) VALUES (2, '0002_order_archival', '<sha256>')",
];
