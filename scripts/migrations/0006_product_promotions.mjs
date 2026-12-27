export const version = 6;
export const name = "0006_product_promotions";
export const description = "Add a manual product promotion badge flag";
export const baseline = false;

export const column = {
  table: "products",
  name: "is_promo",
  sql: "ALTER TABLE products ADD COLUMN is_promo INTEGER NOT NULL DEFAULT 0",
  expected: ["INTEGER", 1, 0, "0"],
};

export const planSql = [
  column.sql,
  "INSERT INTO schema_migrations (version, name, checksum, metadata_json) VALUES (6, '0006_product_promotions', '<sha256>', '<preservation evidence>')",
];
