import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { createClient } from "@libsql/client";
import {
  applyPendingMigrations,
  captureBaseline,
  checkDatabaseReadOnly,
  confirmRemoteTarget,
  currentDataFingerprints,
  discoverMigrations,
  getMigrationStatus,
  migrationChecksum,
  migrationPlan,
  redactMigrationSecrets,
  resolveMigrationTarget,
  verifyDatabase,
  verifyOrderArchival,
} from "../scripts/migration-runner.mjs";
import * as foundation from "../scripts/migrations/0001_central_order_foundation.mjs";
import * as archival from "../scripts/migrations/0002_order_archival.mjs";
import {
  expectedTables,
  ledgerSql,
} from "../scripts/migrations/0000_baseline.mjs";
import * as baseline from "../scripts/migrations/0000_baseline.mjs";

const registeredMigrations = new Map([
  ["0000_baseline.mjs", baseline],
  ["0001_central_order_foundation.mjs", foundation],
  ["0002_order_archival.mjs", archival],
]);

async function createMigrationDirectory(t, filenames) {
  const directory = await mkdtemp(resolve(tmpdir(), "fasrod-migration-discovery-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  for (const filename of filenames) {
    await writeFile(resolve(directory, filename), "// synthetic migration file\n");
  }
  return directory;
}

async function createSyntheticDatabase(t, {
  omitTable = null,
  incompatible = false,
  includeOptional = true,
  includeReviewColumns = true,
  includeSortOrder = true,
  includeUnknownOrderParcels = false,
  duplicateStatusCheck = "absent",
  historyCheck = true,
  flaggedPhoneUnique = true,
  unexpectedRequiredColumn = false,
  orderItemsForeignKey = false,
} = {}) {
  const db = createClient({ url: "file::memory:", intMode: "bigint" });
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
  const optionalReviewAction = includeReviewColumns
    ? ", review_action TEXT NOT NULL DEFAULT ''"
    : "";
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
        size TEXT NOT NULL, qty INTEGER NOT NULL, unit_price REAL NOT NULL,
        line_total REAL NOT NULL
      )
    `,
    products: `
      CREATE TABLE products (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL,
        price REAL NOT NULL, desc_fr TEXT NOT NULL, desc_ar TEXT NOT NULL,
        images TEXT NOT NULL, colors TEXT NOT NULL, sizes TEXT NOT NULL,
        active INTEGER NOT NULL${optionalSortOrder}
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
    await db.execute(sql);
  }
  if (includeUnknownOrderParcels) {
    await db.execute(`
      CREATE TABLE order_parcels (
        parcel_key TEXT PRIMARY KEY,
        payload BLOB NOT NULL
      )
    `);
    await db.execute(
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
      await db.execute({ sql, args });
    }
  }
  for (const [name, table, columns] of [
    ["idx_orders_duplicate_status_created_at", "orders", "duplicate_status, created_at"],
    ["idx_orders_duplicate_of", "orders", "duplicate_of"],
    ["idx_orders_export_batch", "orders", "export_batch_id"],
  ]) {
    await db.execute(`CREATE INDEX ${name} ON ${table} (${columns})`);
  }
  if (includeOptional) {
    await db.execute(
      "CREATE INDEX idx_flagged_phones_active_phone ON flagged_phones (active, phone)"
    );
    await db.execute("CREATE INDEX idx_navex_parcels_phone ON navex_parcels (phone)");
    await db.execute("CREATE INDEX idx_navex_parcels_phone2 ON navex_parcels (phone2)");
    await db.execute("CREATE INDEX idx_navex_parcels_state ON navex_parcels (state)");
  }
  t.after(async () => {
    await db.close();
  });
  return db;
}

test("migration discovery validates and deterministically sorts registered files", async (t) => {
  const directory = await createMigrationDirectory(t, [
    "0002_order_archival.mjs",
    "0000_baseline.mjs",
    "0001_central_order_foundation.mjs",
  ]);
  const discovered = discoverMigrations(directory, registeredMigrations);
  assert.deepEqual(
    discovered.map((migration) => [migration.version, migration.name]),
    [
      [0, "0000_baseline"],
      [1, "0001_central_order_foundation"],
      [2, "0002_order_archival"],
    ]
  );
  assert.deepEqual(
    discoverMigrations(directory, registeredMigrations).map((migration) => migration.name),
    discovered.map((migration) => migration.name)
  );
});

test("migration discovery refuses files not registered by the runner", async (t) => {
  const directory = await createMigrationDirectory(t, [
    "0000_baseline.mjs",
    "0001_central_order_foundation.mjs",
    "0002_order_archival.mjs",
    "0003_unregistered.mjs",
  ]);
  assert.throws(
    () => discoverMigrations(directory, registeredMigrations),
    /Unregistered migration file: 0003_unregistered\.mjs/
  );
});

test("migration discovery rejects duplicate versions and invalid filenames", async (t) => {
  const duplicateDirectory = await createMigrationDirectory(t, [
    "0000_baseline.mjs",
    "0001_central_order_foundation.mjs",
    "0001_alternate_foundation.mjs",
    "0002_order_archival.mjs",
  ]);
  const alternate = {
    ...foundation,
    name: "alternate_foundation",
  };
  const duplicateRegistry = new Map(registeredMigrations);
  duplicateRegistry.set("0001_alternate_foundation.mjs", alternate);
  assert.throws(
    () => discoverMigrations(duplicateDirectory, duplicateRegistry),
    /Duplicate migration version 1/
  );

  const invalidDirectory = await createMigrationDirectory(t, [
    "0000_baseline.mjs",
    "not-a-migration.mjs",
  ]);
  assert.throws(
    () => discoverMigrations(invalidDirectory, registeredMigrations),
    /Invalid migration filename: not-a-migration\.mjs/
  );
});

test("migration discovery rejects version/name metadata mismatches and missing registered files", async (t) => {
  const directory = await createMigrationDirectory(t, [
    "0000_baseline.mjs",
    "0001_central_order_foundation.mjs",
    "0002_order_archival.mjs",
  ]);
  const wrongVersion = new Map(registeredMigrations);
  wrongVersion.set("0001_central_order_foundation.mjs", {
    ...foundation,
    version: 3,
  });
  assert.throws(
    () => discoverMigrations(directory, wrongVersion),
    /filename version\/name does not match migration metadata/
  );

  const wrongName = new Map(registeredMigrations);
  wrongName.set("0001_central_order_foundation.mjs", {
    ...foundation,
    name: "0001_different_name",
  });
  assert.throws(
    () => discoverMigrations(directory, wrongName),
    /filename version\/name does not match migration metadata/
  );

  const invalidVersion = new Map(registeredMigrations);
  invalidVersion.set("0001_central_order_foundation.mjs", {
    ...foundation,
    version: "1",
  });
  assert.throws(
    () => discoverMigrations(directory, invalidVersion),
    /metadata version must be an integer/
  );

  const invalidMetadata = new Map(registeredMigrations);
  invalidMetadata.set("0001_central_order_foundation.mjs", {
    ...foundation,
    description: " ",
  });
  assert.throws(
    () => discoverMigrations(directory, invalidMetadata),
    /metadata is incomplete or invalid/
  );

  const missingDirectory = await createMigrationDirectory(t, [
    "0000_baseline.mjs",
    "0001_central_order_foundation.mjs",
  ]);
  assert.throws(
    () => discoverMigrations(missingDirectory, registeredMigrations),
    /Registered migration file\(s\) are missing: 0002_order_archival\.mjs/
  );
});

function createReadOnlyClientSpy(db) {
  const operations = [];
  const execute = async (target, statement) => {
    const sql = typeof statement === "string" ? statement : statement.sql;
    const normalized = String(sql).trim();
    const upper = normalized.toUpperCase();
    const isSelect = /^SELECT\b/.test(upper);
    const isReadPragma = /^PRAGMA\b/.test(upper) && !/=\s*[^=]/.test(upper);
    if (!isSelect && !isReadPragma) {
      throw new Error(`Read-only client rejected SQL: ${normalized}`);
    }
    operations.push(normalized);
    return target.execute(statement);
  };
  return {
    operations,
    client: {
      execute: (statement) => execute(db, statement),
      transaction: async (mode) => {
        if (mode !== "read") {
          throw new Error(`Read-only client rejected transaction mode: ${mode}`);
        }
        operations.push("BEGIN");
        const tx = await db.transaction(mode);
        return {
          execute: (statement) => execute(tx, statement),
          commit: async () => {
            operations.push("COMMIT");
            return tx.commit();
          },
          rollback: async () => {
            operations.push("ROLLBACK");
            return tx.rollback();
          },
        };
      },
    },
  };
}

async function recordBaseline(db, metadata, checksum = null) {
  await db.execute(ledgerSql);
  await db.execute({
    sql: `
      INSERT INTO schema_migrations (version, name, checksum, metadata_json)
      VALUES (?, ?, ?, ?)
    `,
    args: [
      baseline.version,
      baseline.name,
      checksum ?? await migrationChecksum(baseline),
      JSON.stringify(metadata),
    ],
  });
}

test("baseline is recorded without changing the existing schema or rows", async (t) => {
  const db = await createSyntheticDatabase(t);
  const baselineMetadata = await captureBaseline(db);
  const before = await currentDataFingerprints(db, baselineMetadata);
  const status = await applyPendingMigrations(db);
  assert.deepEqual(status.map((item) => item.name), [
    "0000_baseline",
    "0001_central_order_foundation",
    "0002_order_archival",
  ]);
  const after = await verifyDatabase(db);
  assert.ok(status.every((item) => item.nameMatches && item.checksumMatches));
  assert.equal(after.data.orders.count, before.orders.count);
  assert.equal(after.data.orders.sha256, before.orders.sha256);
  assert.equal(after.data.order_items.count, before.order_items.count);
  assert.equal(after.data.order_items.sha256, before.order_items.sha256);
  assert.equal(baselineMetadata.data, undefined);
  for (const migration of status.filter((item) => item.version > 0)) {
    assert.deepEqual(
      migration.metadata.preservation.before,
      migration.metadata.preservation.after
    );
  }
  const archivalColumn = await db.execute("PRAGMA table_info(orders)");
  assert.ok(
    archivalColumn.rows.some(
      (column) =>
        String(column.name) === "archived_at" &&
        String(column.type).toUpperCase() === "TEXT" &&
        Number(column.notnull) === 0
    )
  );
  const archivalIndex = await db.execute(
    "PRAGMA index_list(orders)"
  );
  assert.ok(
    archivalIndex.rows.some(
      (index) => String(index.name) === "idx_orders_archived_at"
    )
  );
  const archivedRows = await db.execute(
    "SELECT archived_at FROM orders WHERE id = 31"
  );
  assert.equal(archivedRows.rows[0].archived_at, null);
  const source = await db.execute("SELECT source, customer_id FROM orders WHERE id = 31");
  assert.deepEqual(source.rows[0], {
    source: "legacy_unknown",
    customer_id: null,
  });
  const foreignKeys = await db.execute(
    "PRAGMA foreign_key_list(orders)"
  );
  assert.ok(
    foreignKeys.rows.some(
      (key) =>
        String(key.from) === "customer_id" &&
        String(key.table) === "customers" &&
        String(key.to) === "id"
    )
  );
  await db.execute("PRAGMA foreign_keys = ON");
  const first = await db.execute(
    "INSERT INTO customers (display_name) VALUES ('Synthetic one')"
  );
  const second = await db.execute(
    "INSERT INTO customers (display_name) VALUES ('Synthetic two')"
  );
  const firstCustomer = first.lastInsertRowid;
  const secondCustomer = second.lastInsertRowid;
  await db.execute({
    sql: "INSERT INTO customer_phones (customer_id, phone, normalized_phone) VALUES (?, ?, ?)",
    args: [firstCustomer, "11112222", "11112222"],
  });
  await db.execute({
    sql: "INSERT INTO customer_phones (customer_id, phone, normalized_phone) VALUES (?, ?, ?)",
    args: [firstCustomer, "33334444", "33334444"],
  });
  await db.execute({
    sql: "INSERT INTO customer_phones (customer_id, phone, normalized_phone) VALUES (?, ?, ?)",
    args: [secondCustomer, "11112222", "11112222"],
  });
  await assert.rejects(
    db.execute({
      sql: "INSERT INTO customer_phones (customer_id, phone, normalized_phone) VALUES (?, ?, ?)",
      args: [999999n, "55556666", "55556666"],
    }),
    /FOREIGN KEY constraint failed/
  );
});

test("baseline rejects missing required objects and incompatible known columns", async (t) => {
  const missing = await createSyntheticDatabase(t, { omitTable: "products" });
  await assert.rejects(applyPendingMigrations(missing), /products: missing required table/);
  const incompatible = await createSyntheticDatabase(t, { incompatible: true });
  await assert.rejects(
    applyPendingMigrations(incompatible),
    /orders\.name: expected type TEXT, found INTEGER/
  );
});

test("baseline rejects missing or incompatible authoritative constraints", async (t) => {
  const missingCheck = await createSyntheticDatabase(t, { historyCheck: false });
  await assert.rejects(
    applyPendingMigrations(missingCheck),
    /order_review_history: required CHECK constraint is missing/
  );
  const incompatibleCheck = await createSyntheticDatabase(t, {
    duplicateStatusCheck: "invalid",
  });
  await assert.rejects(
    applyPendingMigrations(incompatibleCheck),
    /orders: incompatible or unexpected CHECK constraint/
  );
  const missingUnique = await createSyntheticDatabase(t, {
    flaggedPhoneUnique: false,
  });
  await assert.rejects(
    applyPendingMigrations(missingUnique),
    /flagged_phones: required UNIQUE constraint is missing/
  );
});

test("baseline rejects an unexpected required column without a default", async (t) => {
  const db = await createSyntheticDatabase(t, {
    unexpectedRequiredColumn: true,
  });
  await assert.rejects(
    applyPendingMigrations(db),
    /orders\.external_required: unexpected required column has no default/
  );
});

test("read-only check reports the baseline, counts and foreign-key mode without creating a ledger", async (t) => {
  const db = await createSyntheticDatabase(t);
  const before = await db.execute(
    "SELECT name, type, sql FROM sqlite_master ORDER BY type, name"
  );
  await db.execute("PRAGMA foreign_keys = ON");

  const result = await checkDatabaseReadOnly(db);

  const after = await db.execute(
    "SELECT name, type, sql FROM sqlite_master ORDER BY type, name"
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.counts, { orders: "1", order_items: "1" });
  assert.equal(result.foreignKeys, 1);
  assert.deepEqual(after.rows, before.rows);
  assert.equal(
    after.rows.some((row) => String(row.name) === "schema_migrations"),
    false
  );
});

test("read-only check reports schema discrepancies and still returns safe counts", async (t) => {
  const db = await createSyntheticDatabase(t, { incompatible: true });
  const result = await checkDatabaseReadOnly(db);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("orders.name")));
  assert.deepEqual(result.counts, { orders: "1", order_items: "1" });
});

test("status, plan, verify and check use only read-only SQL operations", async (t) => {
  const db = await createSyntheticDatabase(t);
  await applyPendingMigrations(db);
  const spy = createReadOnlyClientSpy(db);
  const assertReadOnly = () => {
    assert.ok(
      spy.operations.every(
        (operation) =>
          ["BEGIN", "COMMIT", "ROLLBACK"].includes(operation) ||
          /^SELECT\b/i.test(operation) ||
          (/^PRAGMA\b/i.test(operation) && !/=\s*[^=]/i.test(operation))
      ),
      `Unexpected operation(s): ${spy.operations.join(" | ")}`
    );
    spy.operations.length = 0;
  };

  await spy.client.execute(
    "SELECT 1 AS present FROM sqlite_master WHERE name = 'schema_migrations'"
  );
  await getMigrationStatus(spy.client);
  assertReadOnly();

  assert.ok(migrationPlan().length > 0);
  assert.deepEqual(spy.operations, []);

  await verifyDatabase(spy.client);
  assertReadOnly();

  await checkDatabaseReadOnly(spy.client);
  assertReadOnly();
});

test("read-only check reports an old ledger without treating it as a schema error", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await db.execute(
    "INSERT INTO schema_migrations (version, name) VALUES (1, 'central-order-foundation')"
  );
  const before = await db.execute(
    "SELECT sql FROM sqlite_master WHERE name = 'schema_migrations'"
  );

  const result = await checkDatabaseReadOnly(db);

  const after = await db.execute(
    "SELECT sql FROM sqlite_master WHERE name = 'schema_migrations'"
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(
    result.ledger.notice,
    "ancien registre détecté : adoption non implémentée"
  );
  assert.deepEqual(
    result.ledger.columns.map((column) => column.name),
    ["version", "name", "applied_at"]
  );
  assert.equal(result.ledger.rowCount, "1");
  assert.deepEqual(after.rows, before.rows);
});

test("optional tables may be absent and unsupported order_parcels is left untouched", async (t) => {
  const db = await createSyntheticDatabase(t, { includeOptional: false });
  const status = await applyPendingMigrations(db);
  assert.equal(status.length, 3);
  const unknownTable = await createSyntheticDatabase(t, {
    includeOptional: false,
    includeUnknownOrderParcels: true,
  });
  const unknownStatus = await applyPendingMigrations(unknownTable);
  assert.equal(unknownStatus.length, 3);
  const parcel = await unknownTable.execute(
    "SELECT payload FROM order_parcels WHERE parcel_key = 'synthetic'"
  );
  assert.deepEqual([...new Uint8Array(parcel.rows[0].payload)], [1]);
});

test("documented compatible legacy variants pass baseline validation", async (t) => {
  const db = await createSyntheticDatabase(t, {
    includeReviewColumns: false,
    includeSortOrder: false,
    duplicateStatusCheck: "valid",
    orderItemsForeignKey: true,
  });
  const status = await applyPendingMigrations(db);
  assert.equal(status.length, 3);
  await verifyDatabase(db);
});

test("central-order migration adds REFERENCES columns with foreign_keys enabled", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute("PRAGMA foreign_keys = ON");
  assert.equal(
    Number((await db.execute("PRAGMA foreign_keys")).rows[0].foreign_keys),
    1
  );

  await applyPendingMigrations(db);

  const columns = await db.execute("PRAGMA table_info(orders)");
  const customerId = columns.rows.find(
    (column) => String(column.name) === "customer_id"
  );
  const source = columns.rows.find(
    (column) => String(column.name) === "source"
  );
  assert.equal(Number(customerId.notnull), 0);
  assert.equal(Number(source.notnull), 1);
  assert.equal(String(source.dflt_value), "'legacy_unknown'");
  assert.equal(
    Number((await db.execute("PRAGMA foreign_keys")).rows[0].foreign_keys),
    1
  );
});

test("a failed transaction rolls back intermediate DDL and can be retried", async (t) => {
  const db = await createSyntheticDatabase(t);
  const foreignKeysBefore = await db.execute("PRAGMA foreign_keys");
  await assert.rejects(
    applyPendingMigrations(db, { faultAfterStatement: 4 }),
    /Injected failure after migration statement 4/
  );
  const partial = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('customers', 'customer_phones', 'order_activity')"
  );
  assert.equal(partial.rows.length, 0);
  await assert.rejects(
    verifyDatabase(db),
    /pending migration\(s\): 0001_central_order_foundation, 0002_order_archival/
  );
  await db.execute(`
    INSERT INTO orders (
      name, address, city, governorate, phone, phone2,
      product_id, designation, qty, item_price, delivery_fee, total
    ) VALUES ('Post-failure order', 'A', 'B', 'C', '11112222', '',
      'prod-2', 'Item', 1, 15, 8, 23)
  `);
  const retried = await applyPendingMigrations(db);
  assert.deepEqual(retried.map((item) => item.version), [0, 1, 2]);
  const secondRun = await applyPendingMigrations(db);
  assert.deepEqual(secondRun.map((item) => item.version), [0, 1, 2]);
  assert.equal(
    Number(
      (await db.execute("SELECT COUNT(*) AS count FROM schema_migrations")).rows[0]
        .count
    ),
    3
  );
  const foreignKeysAfter = await db.execute("PRAGMA foreign_keys");
  assert.equal(
    Number(foreignKeysAfter.rows[0].foreign_keys),
    Number(foreignKeysBefore.rows[0].foreign_keys)
  );
});

test("a compatible pre-existing partial object is verified and resumed", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute(`
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  const status = await applyPendingMigrations(db);
  assert.equal(status.length, 3);
  const customerTable = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'customers'"
  );
  assert.equal(customerTable.rows.length, 1);
});

test("an incompatible pre-existing partial object is rejected", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute("CREATE TABLE customers (id TEXT PRIMARY KEY)");
  await assert.rejects(
    applyPendingMigrations(db),
    /Existing customers has an incompatible shape/
  );
});

test("legitimate new orders do not invalidate migration verification", async (t) => {
  const db = await createSyntheticDatabase(t);
  await applyPendingMigrations(db);
  const inserted = await db.execute(`
    INSERT INTO orders (
      name, address, city, governorate, phone, phone2,
      product_id, designation, qty, item_price, delivery_fee, total
    ) VALUES ('New order', 'A', 'B', 'C', '11112222', '',
      'prod-2', 'Item', 1, 15, 8, 23)
  `);
  await db.execute({
    sql: `
      INSERT INTO order_items (
        order_id, product_id, product_name, color, size, qty, unit_price, line_total
      ) VALUES (?, 'prod-2', 'New product', 'Red', 'L', 1, 15, 15)
    `,
    args: [inserted.lastInsertRowid],
  });
  const verified = await verifyDatabase(db);
  assert.equal(verified.data.orders.count, "2");
  assert.equal(verified.data.order_items.count, "2");
});

test("legitimate order-item edits do not invalidate migration verification", async (t) => {
  const db = await createSyntheticDatabase(t);
  await applyPendingMigrations(db);
  await db.execute(
    "UPDATE order_items SET qty = 2, line_total = 30 WHERE id = 41"
  );
  const verified = await verifyDatabase(db);
  assert.equal(verified.data.orders.count, "1");
  assert.equal(verified.data.order_items.count, "1");
});

test("data changed inside migration transaction causes rollback and safe retry", async (t) => {
  const db = await createSyntheticDatabase(t);
  await assert.rejects(
    applyPendingMigrations(db, {
      mutateDuringMigration: async (tx, version) => {
        if (version === 1) {
          await tx.execute("UPDATE orders SET total = 999 WHERE id = 31");
        }
      },
    }),
    /0001_central_order_foundation changed orders/
  );
  const rolledBack = await db.execute(
    "SELECT total FROM orders WHERE id = 31"
  );
  assert.equal(Number(rolledBack.rows[0].total), 23);
  const foundation = await db.execute(
    "SELECT version FROM schema_migrations WHERE version = 1"
  );
  assert.equal(foundation.rows.length, 0);
  await assert.rejects(
    verifyDatabase(db),
    /pending migration\(s\): 0001_central_order_foundation, 0002_order_archival/
  );
  const retried = await applyPendingMigrations(db);
  assert.equal(retried.every((migration) => migration.applied), true);
  await verifyDatabase(db);
});

test("normal application writes after migration preserve verifiability", async (t) => {
  const db = await createSyntheticDatabase(t);
  await applyPendingMigrations(db);
  await db.execute("UPDATE orders SET total = 999 WHERE id = 31");
  await db.execute(
    "UPDATE order_items SET qty = 3, line_total = 45 WHERE id = 41"
  );
  const verified = await verifyDatabase(db);
  assert.equal(verified.data.orders.count, "1");
  assert.equal(verified.data.order_items.count, "1");
});

test("applied migrations without preservation evidence are not treated as verified", async (t) => {
  const db = await createSyntheticDatabase(t);
  await applyPendingMigrations(db);
  await db.execute(
    "UPDATE schema_migrations SET metadata_json = '{}' WHERE version = 1"
  );
  await assert.rejects(
    verifyDatabase(db),
    /0001_central_order_foundation: migration-time data-preservation evidence is missing/
  );
  await assert.rejects(
    applyPendingMigrations(db),
    /0001_central_order_foundation: migration-time data-preservation evidence is missing/
  );
});

test("an applied migration checksum mismatch is refused", async (t) => {
  const db = await createSyntheticDatabase(t);
  await applyPendingMigrations(db);
  await db.execute(
    "UPDATE schema_migrations SET checksum = 'changed' WHERE version = 1"
  );
  await assert.rejects(
    applyPendingMigrations(db),
    /Applied migration file checksum changed: 0001_central_order_foundation/
  );
});

test("the legacy three-column migration ledger is preserved and refused", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  await db.execute(
    "INSERT INTO schema_migrations (version, name) VALUES (1, 'central-order-foundation')"
  );

  await assert.rejects(
    applyPendingMigrations(db),
    /Legacy schema_migrations ledger detected.*will not alter it or invent checksums/
  );
  const history = await db.execute(
    "SELECT version, name FROM schema_migrations"
  );
  assert.deepEqual(history.rows[0], {
    version: 1n,
    name: "central-order-foundation",
  });
  const tables = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('customers', 'order_activity')"
  );
  assert.equal(tables.rows.length, 0);
});

test("a new-format ledger without unique migration names is rejected", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute(`
    CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now')),
      metadata_json TEXT NOT NULL DEFAULT '{}'
    )
  `);
  await db.execute(
    "INSERT INTO schema_migrations (version, name, checksum) VALUES (0, '0000_baseline', 'synthetic')"
  );
  await db.execute(
    "INSERT INTO schema_migrations (version, name, checksum) VALUES (1, '0000_baseline', 'synthetic')"
  );

  await assert.rejects(
    applyPendingMigrations(db),
    /name must have a non-partial unique index/
  );
  const history = await db.execute(
    "SELECT COUNT(*) AS count FROM schema_migrations"
  );
  assert.equal(Number(history.rows[0].count), 2);
});

test("a baseline checksum mismatch is detected before foundation DDL", async (t) => {
  const db = await createSyntheticDatabase(t);
  const metadata = await captureBaseline(db);
  await recordBaseline(db, metadata, "incorrect-checksum");

  await assert.rejects(
    applyPendingMigrations(db),
    /Applied migration file checksum changed: 0000_baseline/
  );
  const customers = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'customers'"
  );
  assert.equal(customers.rows.length, 0);
});

test("verify refuses a baseline ledger with pending migrations", async (t) => {
  const db = await createSyntheticDatabase(t);
  const metadata = await captureBaseline(db);
  await recordBaseline(db, metadata);

  await assert.rejects(
    verifyDatabase(db),
    /Migration verification failed; pending migration\(s\): 0001_central_order_foundation, 0002_order_archival/
  );
});

test("applied migration names are checked before SQL executes", async (t) => {
  const db = await createSyntheticDatabase(t);
  await applyPendingMigrations(db);
  await db.execute(
    "UPDATE schema_migrations SET name = 'unexpected-name' WHERE version = 1"
  );

  await assert.rejects(
    applyPendingMigrations(db),
    /Migration ledger identity mismatch: version 1 expected 0001_central_order_foundation/
  );
  await assert.rejects(
    verifyDatabase(db),
    /Migration ledger identity mismatch/
  );
  const customers = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'customers'"
  );
  assert.equal(customers.rows.length, 1);
});

test("unknown or mismatched migration versions are rejected before SQL executes", async (t) => {
  const db = await createSyntheticDatabase(t);
  await applyPendingMigrations(db);
  await db.execute(
    "UPDATE schema_migrations SET version = 99 WHERE version = 2"
  );

  await assert.rejects(
    applyPendingMigrations(db),
    /Migration ledger contains unknown version\(s\): 99/
  );
  await assert.rejects(
    verifyDatabase(db),
    /Migration ledger contains unknown version\(s\): 99/
  );
});

test("archival migration preserves order and item fingerprints and is idempotent", async (t) => {
  const db = await createSyntheticDatabase(t);
  const baselineMetadata = await captureBaseline(db);
  const before = await currentDataFingerprints(db, baselineMetadata);

  const firstRun = await applyPendingMigrations(db);
  assert.equal(firstRun.find((item) => item.version === 2).applied, true);
  await verifyOrderArchival(db);

  const secondRun = await applyPendingMigrations(db);
  assert.equal(secondRun.filter((item) => item.version === 2).length, 1);
  const after = await verifyDatabase(db);
  assert.deepEqual(after.data.orders, before.orders);
  assert.deepEqual(after.data.order_items, before.order_items);
  assert.equal(
    Number(
      (await db.execute(
        "SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 2"
      )).rows[0].count
    ),
    1
  );
  assert.equal(
    (await db.execute("SELECT archived_at FROM orders WHERE id = 31")).rows[0]
      .archived_at,
    null
  );
});

test("archival migration resumes when the TEXT column exists but its index does not", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute("ALTER TABLE orders ADD COLUMN archived_at TEXT");

  const status = await applyPendingMigrations(db);
  assert.equal(status.find((item) => item.version === 2).applied, true);
  await verifyOrderArchival(db);
  assert.equal(
    (await db.execute("SELECT archived_at FROM orders WHERE id = 31")).rows[0]
      .archived_at,
    null
  );
});

test("archival migration rejects an existing archived_at column with a non-TEXT type", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute("ALTER TABLE orders ADD COLUMN archived_at INTEGER");

  await assert.rejects(
    applyPendingMigrations(db),
    /Existing orders\.archived_at has an incompatible type: expected TEXT, found INTEGER/
  );
});

test("archival migration rejects NOT NULL and defaulted archived_at columns", async (t) => {
  const notNull = await createSyntheticDatabase(t);
  await notNull.execute(
    "ALTER TABLE orders ADD COLUMN archived_at TEXT NOT NULL DEFAULT ''"
  );
  await assert.rejects(
    applyPendingMigrations(notNull),
    /expected nullable TEXT with no default/
  );

  const defaulted = await createSyntheticDatabase(t);
  await defaulted.execute(
    "ALTER TABLE orders ADD COLUMN archived_at TEXT DEFAULT ''"
  );
  await assert.rejects(
    applyPendingMigrations(defaulted),
    /expected nullable TEXT with no default/
  );
});

test("archival migration refuses an incompatible pre-existing archive index", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute("ALTER TABLE orders ADD COLUMN archived_at TEXT");
  await db.execute(
    "CREATE INDEX idx_orders_archived_at ON orders (total)"
  );

  await assert.rejects(
    applyPendingMigrations(db),
    /Existing index idx_orders_archived_at has an incompatible definition/
  );
  const archivalRecord = await db.execute(
    "SELECT version FROM schema_migrations WHERE version = 2"
  );
  assert.equal(archivalRecord.rows.length, 0);
});

test("archival migration refuses an incompatible index before adding its column", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute(
    "CREATE INDEX idx_orders_archived_at ON orders (total)"
  );
  await assert.rejects(
    applyPendingMigrations(db),
    /Existing index idx_orders_archived_at has an incompatible definition/
  );
  const columns = await db.execute("PRAGMA table_info(orders)");
  assert.equal(
    columns.rows.some((column) => String(column.name) === "archived_at"),
    false
  );
});

test("archival migration validates index direction and collation", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute("ALTER TABLE orders ADD COLUMN archived_at TEXT");
  await db.execute(
    "CREATE INDEX idx_orders_archived_at ON orders (archived_at DESC)"
  );
  await assert.rejects(
    applyPendingMigrations(db),
    /Existing index idx_orders_archived_at has an incompatible definition/
  );
});

test("archival migration rolls back DDL failures and retry preserves all order data", async (t) => {
  for (const faultAfterStatement of [1, 2]) {
    const db = await createSyntheticDatabase(t);
    const baselineMetadata = await captureBaseline(db);
    const before = await currentDataFingerprints(db, baselineMetadata);

    await assert.rejects(
      applyPendingMigrations(db, {
        faultAfterStatement,
        faultMigrationVersion: 2,
      }),
      new RegExp(`Injected failure after migration statement ${faultAfterStatement}`)
    );
    const partialColumn = await db.execute("PRAGMA table_info(orders)");
    assert.equal(
      partialColumn.rows.some((column) => String(column.name) === "archived_at"),
      false
    );
    const versionTwo = await db.execute(
      "SELECT version FROM schema_migrations WHERE version = 2"
    );
    assert.equal(versionTwo.rows.length, 0);

    await applyPendingMigrations(db);
    const after = await verifyDatabase(db);
    assert.deepEqual(after.data.orders, before.orders);
    assert.deepEqual(after.data.order_items, before.order_items);
  }
});

test("remote targets require explicit opt-in, exact host, and a terminal", async () => {
  const env = {
    MIGRATION_DATABASE_URL: "https://db-example.turso.io",
    MIGRATION_AUTH_TOKEN: "synthetic-token",
  };
  assert.throws(
    () => resolveMigrationTarget(env, []),
    /pass --remote explicitly/
  );
  assert.throws(
    () => resolveMigrationTarget(env, ["--remote"]),
    /pass --expect-host/
  );
  assert.throws(
    () =>
      resolveMigrationTarget(env, [
        "--remote",
        "--expect-host",
        "wrong.example",
      ]),
    /does not match/
  );
  const target = resolveMigrationTarget(env, [
    "--remote",
    "--expect-host",
    "db-example.turso.io",
  ]);
  assert.equal(target.kind, "remote");
  assert.equal(target.host, "db-example.turso.io");
  await assert.rejects(
    confirmRemoteTarget(
      target,
      { isTTY: false },
      { isTTY: false, write() {} }
    ),
    /interactive terminal is required/
  );
  const rejectedInput = new PassThrough();
  const rejectedOutput = new PassThrough();
  rejectedInput.isTTY = true;
  rejectedOutput.isTTY = true;
  rejectedInput.end("wrong.example\n");
  await assert.rejects(
    confirmRemoteTarget(target, rejectedInput, rejectedOutput),
    /host confirmation did not match/
  );
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = true;
  output.isTTY = true;
  input.end(`${target.host}\n`);
  await confirmRemoteTarget(target, input, output);
});

test("remote HTTP and non-HTTPS URLs are rejected without connecting", () => {
  assert.throws(
    () =>
      resolveMigrationTarget(
        {
          MIGRATION_DATABASE_URL: "http://db-example.turso.io",
          MIGRATION_AUTH_TOKEN: "synthetic-token",
        },
        ["--remote", "--expect-host", "db-example.turso.io"]
      ),
    /must use HTTPS/
  );
  assert.throws(
    () =>
      resolveMigrationTarget(
        {
          MIGRATION_DATABASE_URL: "libsql://db-example.turso.io",
          MIGRATION_AUTH_TOKEN: "synthetic-token",
        },
        ["--remote", "--expect-host", "db-example.turso.io"]
      ),
    /rewrite it as https:\/\/db-example\.turso\.io with the same host/
  );
});

test("migration errors redact configured URL and auth token", () => {
  const env = {
    MIGRATION_DATABASE_URL: "https://db-example.turso.io",
    MIGRATION_AUTH_TOKEN: "synthetic-secret-token",
  };
  const redacted = redactMigrationSecrets(
    `Request failed for ${env.MIGRATION_DATABASE_URL}; token=${env.MIGRATION_AUTH_TOKEN}`,
    env
  );
  assert.equal(redacted.includes(env.MIGRATION_DATABASE_URL), false);
  assert.equal(redacted.includes(env.MIGRATION_AUTH_TOKEN), false);
});

test("short auth tokens are redacted without corrupting unrelated error text", () => {
  const env = {
    MIGRATION_DATABASE_URL: "https://db-example.turso.io",
    MIGRATION_AUTH_TOKEN: "x",
  };
  const redacted = redactMigrationSecrets(
    "Remote target refused; pass --expect-host <hostname>; token=x",
    env
  );
  assert.equal(redacted, "Remote target refused; pass --expect-host <hostname>; token=[redacted]");
});

test("the plan is static SQL and target parsing uses only migration variables", () => {
  const plan = migrationPlan();
  assert.deepEqual(plan.map((item) => item.name), [
    "0000_baseline",
    "0001_central_order_foundation",
    "0002_order_archival",
  ]);
  assert.ok(plan[1].sql.some((sql) => sql.includes("legacy_unknown")));
  assert.ok(plan[2].sql.includes("ALTER TABLE orders ADD COLUMN archived_at TEXT"));
  assert.ok(plan[2].sql.some((sql) => sql.includes("idx_orders_archived_at")));
  const target = resolveMigrationTarget(
    {
      MIGRATION_DATABASE_URL: "file:./synthetic.db",
      TURSO_DATABASE_URL: "libsql://ignored.invalid",
    },
    []
  );
  assert.equal(target.kind, "local");
});
