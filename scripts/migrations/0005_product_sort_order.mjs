export const version = 5;
export const name = "0005_product_sort_order";
export const description =
  "Add stable product display ordering, initializing only when adding the column";
export const baseline = false;

export const column = {
  table: "products",
  name: "sort_order",
  sql: "ALTER TABLE products ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0",
  expected: ["INTEGER", 1, 0, "0"],
};

export const assignUnsetSortOrderSql = `
  UPDATE products
  SET sort_order = (
    SELECT display_position * 10
    FROM (
      SELECT id, ROW_NUMBER() OVER (ORDER BY rowid) AS display_position
      FROM products
    ) AS ordered_products
    WHERE ordered_products.id = products.id
  )
  WHERE sort_order = 0
`;

export const planSql = [
  column.sql,
  "-- Execute the following backfill only when this migration adds products.sort_order.",
  assignUnsetSortOrderSql.trim(),
  "INSERT INTO schema_migrations (version, name, checksum, metadata_json) VALUES (5, '0005_product_sort_order', '<sha256>', '<preservation evidence>')",
];
