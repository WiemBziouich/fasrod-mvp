import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  formatSafeErrorCauseChain,
  getMigrationStatus,
  inspectMigrationAuthToken,
  migrationChecksum,
  migrationChecksumFromContents,
  migrationPlan,
  redactMigrationSecrets,
  resolveMigrationTarget,
  safeMigrationErrorMessage,
  verifyDatabase,
  verifyNavexShipmentTracking,
  verifyOrderArchival,
} from "../scripts/migration-runner.mjs";
import * as foundation from "../scripts/migrations/0001_central_order_foundation.mjs";
import * as archival from "../scripts/migrations/0002_order_archival.mjs";
import * as navexShipmentTracking from "../scripts/migrations/0003_navex_shipment_tracking.mjs";
import {
  getLegacySourceCount,
} from "../scripts/migrations/0003_navex_shipment_tracking.mjs";
import {
  expectedTables,
  ledgerSql,
} from "../scripts/migrations/0000_baseline.mjs";
import * as baseline from "../scripts/migrations/0000_baseline.mjs";

const registeredMigrations = new Map([
  ["0000_baseline.mjs", baseline],
  ["0001_central_order_foundation.mjs", foundation],
  ["0002_order_archival.mjs", archival],
  ["0003_navex_shipment_tracking.mjs", navexShipmentTracking],
]);
const EXPECTED_BASELINE_CHECKSUM =
  "3565010fcb686529e1ce3bdcceb099fe406344115e7186ada1b933dcb7182475";
const PREVIOUS_BASELINE_CHECKSUM =
  "331cb3083e08913bbec574cb30a31a8d13c1e68861c6866f5eba3774a9ae4891";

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
  orderItemsChecks = "valid",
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
    "0003_navex_shipment_tracking.mjs",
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
      [3, "0003_navex_shipment_tracking"],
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
    "0003_navex_shipment_tracking.mjs",
    "0004_unregistered.mjs",
  ]);
  assert.throws(
    () => discoverMigrations(directory, registeredMigrations),
    /Unregistered migration file: 0004_unregistered\.mjs/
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
    "0003_navex_shipment_tracking.mjs",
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
    /Registered migration file\(s\) are missing: 0002_order_archival\.mjs, 0003_navex_shipment_tracking\.mjs/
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

function createTransactionClosingClient(db, shouldClose, failure) {
  const statements = [];
  return {
    statements,
    client: {
      transaction: async (mode) => {
        const transaction = await db.transaction(mode);
        let closedByFailure = false;
        return {
          get closed() {
            return closedByFailure || transaction.closed;
          },
          execute: async (statement) => {
            const sql = typeof statement === "string" ? statement : statement.sql;
            statements.push(String(sql).trim());
            if (shouldClose(String(sql).trim())) {
              closedByFailure = true;
              throw failure;
            }
            if (closedByFailure) {
              throw new Error("Unexpected query after transaction closure.");
            }
            return transaction.execute(statement);
          },
          commit: () => transaction.commit(),
          rollback: () => transaction.rollback(),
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

test("migration checksums are stable across LF and CRLF", () => {
  const lf = Buffer.from("first line\nsecond line\n");
  const crlf = Buffer.from("first line\r\nsecond line\r\n");
  assert.equal(
    migrationChecksumFromContents(lf),
    migrationChecksumFromContents(crlf)
  );
});

test("baseline is recorded without changing the existing schema or rows", async (t) => {
  const db = await createSyntheticDatabase(t);
  const baselineMetadata = await captureBaseline(db);
  const before = await currentDataFingerprints(db, baselineMetadata);
  const status = await applyPendingMigrations(db);
  assert.deepEqual(status.map((item) => item.name), [
    "0000_baseline",
    "0001_central_order_foundation",
    "0002_order_archival",
    "0003_navex_shipment_tracking",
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

test("legacy CRLF baseline checksums remain valid", async (t) => {
  const db = await createSyntheticDatabase(t);
  const metadata = await captureBaseline(db);
  const source = await readFile(
    new URL("../scripts/migrations/0000_baseline.mjs", import.meta.url)
  );
  const normalizedSource = source.toString("utf8").replace(/\r\n/g, "\n");
  const legacyWindowsChecksum = createHash("sha256")
    .update(normalizedSource.replace(/\n/g, "\r\n"), "utf8")
    .digest("hex");

  await recordBaseline(db, metadata, legacyWindowsChecksum);
  const status = await getMigrationStatus(db);
  const baselineStatus = status.find((item) => item.version === 0);

  assert.equal(baselineStatus?.checksum, EXPECTED_BASELINE_CHECKSUM);
  assert.equal(baselineStatus?.checksumMatches, true);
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

test("baseline requires exactly the three production order-item CHECK constraints", async (t) => {
  const valid = await createSyntheticDatabase(t, { orderItemsChecks: "valid" });
  await assert.doesNotReject(applyPendingMigrations(valid));

  const missing = await createSyntheticDatabase(t, {
    orderItemsChecks: "missing",
  });
  await assert.rejects(
    applyPendingMigrations(missing),
    /order_items: required CHECK constraint is missing/
  );

  const extra = await createSyntheticDatabase(t, { orderItemsChecks: "extra" });
  await assert.rejects(
    applyPendingMigrations(extra),
    /order_items: incompatible or unexpected CHECK constraint/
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

test("read-only check preserves inspection errors when the transaction closes", async (t) => {
  const db = await createSyntheticDatabase(t);
  const originalError = new Error("Synthetic transaction begin failure.");
  const spy = createTransactionClosingClient(
    db,
    (sql) => sql.includes("FROM sqlite_master"),
    originalError
  );

  await assert.rejects(
    checkDatabaseReadOnly(spy.client),
    (error) => error === originalError
  );
  assert.equal(spy.statements.length, 1);
});

test("unique-constraint inspection does not continue after its transaction closes", async (t) => {
  const db = await createSyntheticDatabase(t);
  const originalError = new Error("Synthetic unique-index inspection failure.");
  const spy = createTransactionClosingClient(
    db,
    (sql) => /^PRAGMA index_xinfo\(/i.test(sql),
    originalError
  );

  await assert.rejects(
    checkDatabaseReadOnly(spy.client),
    (error) => error === originalError
  );
  const failureIndex = spy.statements.findIndex(
    (sql) => /^PRAGMA index_xinfo\(/i.test(sql)
  );
  assert.notEqual(failureIndex, -1);
  assert.equal(spy.statements.length, failureIndex + 1);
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
  assert.equal(status.length, 4);
  const unknownTable = await createSyntheticDatabase(t, {
    includeOptional: false,
    includeUnknownOrderParcels: true,
  });
  const unknownStatus = await applyPendingMigrations(unknownTable);
  assert.equal(unknownStatus.length, 4);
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
  assert.equal(status.length, 4);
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

test("a failed migration batch rolls back intermediate DDL and can be retried", async (t) => {
  const db = await createSyntheticDatabase(t);
  const foreignKeysBefore = await db.execute("PRAGMA foreign_keys");
  await assert.rejects(
    applyPendingMigrations(db, { faultAfterStatement: 4 }),
    /0001_central_order_foundation: batch statement 5 failed; original error: malformed JSON/
  );
  const partial = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('customers', 'customer_phones', 'order_activity')"
  );
  assert.equal(partial.rows.length, 0);
  await assert.rejects(
    verifyDatabase(db),
    /pending migration\(s\): 0001_central_order_foundation, 0002_order_archival, 0003_navex_shipment_tracking/
  );
  await db.execute(`
    INSERT INTO orders (
      name, address, city, governorate, phone, phone2,
      product_id, designation, qty, item_price, delivery_fee, total
    ) VALUES ('Post-failure order', 'A', 'B', 'C', '11112222', '',
      'prod-2', 'Item', 1, 15, 8, 23)
  `);
  const retried = await applyPendingMigrations(db);
  assert.deepEqual(retried.map((item) => item.version), [0, 1, 2, 3]);
  const secondRun = await applyPendingMigrations(db);
  assert.deepEqual(secondRun.map((item) => item.version), [0, 1, 2, 3]);
  assert.equal(
    Number(
      (await db.execute("SELECT COUNT(*) AS count FROM schema_migrations")).rows[0]
        .count
    ),
    4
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
  assert.equal(status.length, 4);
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

test("the previous baseline checksum remains compatible after tightening its schema checks", async (t) => {
  const db = await createSyntheticDatabase(t);
  const metadata = await captureBaseline(db);
  await recordBaseline(db, metadata, PREVIOUS_BASELINE_CHECKSUM);

  const status = await applyPendingMigrations(db);

  assert.equal(status[0].checksumMatches, true);
  assert.equal(status.every((migration) => migration.applied), true);
});

test("verify refuses a baseline ledger with pending migrations", async (t) => {
  const db = await createSyntheticDatabase(t);
  const metadata = await captureBaseline(db);
  await recordBaseline(db, metadata);

  await assert.rejects(
    verifyDatabase(db),
    /Migration verification failed; pending migration\(s\): 0001_central_order_foundation, 0002_order_archival, 0003_navex_shipment_tracking/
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

test("archival migration batch rolls back DDL failures and retry preserves all order data", async (t) => {
  for (const faultAfterStatement of [1, 2]) {
    const db = await createSyntheticDatabase(t);
    const baselineMetadata = await captureBaseline(db);
    const before = await currentDataFingerprints(db, baselineMetadata);

    await assert.rejects(
      applyPendingMigrations(db, {
        faultAfterStatement,
        faultMigrationVersion: 2,
      }),
      /0002_order_archival: batch statement \d+ failed; original error: malformed JSON/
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

test("Navex migration backfills legacy parcels as candidates and resumes safely", async (t) => {
  const db = await createSyntheticDatabase(t);
  const legacyRows = [
    [
      "123456789012",
      "21234567",
      "29876543",
      "returned",
      "Retour dépôt",
      "Retour en cours",
      125,
      "2026-10-01",
      31,
      "2026-10-01 08:00:00",
      "2026-10-02 09:00:00",
      "2026-10-02 09:00:00",
    ],
    [
      "234567890123",
      "21112222",
      "",
      "in_transit",
      "En cours",
      "",
      null,
      "2026-10-03",
      99999,
      "2026-10-03 08:00:00",
      "2026-10-03 08:00:00",
      "2026-10-03 08:00:00",
    ],
  ];
  for (const row of legacyRows) {
    await db.execute({
      sql: `
        INSERT INTO navex_parcels (
          code, phone, phone2, state, state_raw, motif, price, parcel_date,
          order_id, first_seen_at, state_changed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      args: row,
    });
  }
  const legacyBefore = await db.execute(
    "SELECT * FROM navex_parcels ORDER BY code"
  );
  const baselineChecksum = await migrationChecksum(baseline);
  assert.equal(baselineChecksum, EXPECTED_BASELINE_CHECKSUM);

  await assert.rejects(
    applyPendingMigrations(db, {
      faultAfterStatement: 1,
      faultMigrationVersion: navexShipmentTracking.version,
    }),
    /0003_navex_shipment_tracking: batch statement 2 failed; original error: malformed JSON/
  );
  const rolledBackTables = await db.execute(`
    SELECT name FROM sqlite_master
    WHERE type = 'table'
      AND name IN (
        'navex_shipments',
        'navex_shipment_events',
        'navex_order_shipment_associations'
      )
  `);
  assert.equal(rolledBackTables.rows.length, 0);
  assert.deepEqual(
    (await db.execute(
      "SELECT * FROM navex_parcels ORDER BY code"
    )).rows,
    legacyBefore.rows
  );
  await assert.rejects(
    verifyDatabase(db),
    /pending migration\(s\): 0003_navex_shipment_tracking/
  );

  const status = await applyPendingMigrations(db);
  assert.equal(status.find((item) => item.version === 3)?.applied, true);
  assert.equal(status.find((item) => item.version === 0)?.checksum, baselineChecksum);
  assert.equal(status.find((item) => item.version === 3)?.checksumMatches, true);
  await verifyNavexShipmentTracking(db);
  await verifyDatabase(db);

  const copied = await db.execute(`
    SELECT code, phone, phone2, price_millimes, parcel_date, legacy_state,
      legacy_state_raw, legacy_state_changed_at, legacy_order_id, motif,
      first_seen_at, created_at, updated_at
    FROM navex_shipments
    ORDER BY code
  `);
  assert.equal(copied.rows.length, legacyRows.length);
  assert.equal(copied.rows[0].code, "123456789012");
  assert.equal(Number(copied.rows[0].price_millimes), 125000);
  assert.equal(copied.rows[0].legacy_state, "returned");
  assert.equal(copied.rows[0].legacy_state_raw, "Retour dépôt");
  assert.equal(Number(copied.rows[0].legacy_order_id), 31);
  assert.equal(copied.rows[1].code, "234567890123");
  assert.equal(copied.rows[1].price_millimes, null);
  assert.equal(Number(copied.rows[1].legacy_order_id), 99999);
  assert.equal(
    Number(
      (await db.execute(
        "SELECT COUNT(*) AS count FROM navex_order_shipment_associations"
      )).rows[0].count
    ),
    0
  );
  assert.deepEqual(
    (await db.execute(
      "SELECT * FROM navex_parcels ORDER BY code"
    )).rows,
    legacyBefore.rows
  );

  await db.execute("DELETE FROM schema_migrations WHERE version = 3");
  await db.execute("DROP INDEX uq_navex_active_shipment_per_order");
  await db.execute("DROP TRIGGER navex_shipment_events_prevent_update");
  const resumed = await applyPendingMigrations(db);
  assert.equal(resumed.find((item) => item.version === 3)?.applied, true);
  await verifyNavexShipmentTracking(db);
  assert.equal(
    Number(
      (await db.execute(
        "SELECT COUNT(*) AS count FROM navex_shipments"
      )).rows[0].count
    ),
    legacyRows.length
  );
  assert.equal(
    Number(
      (await db.execute(
        "SELECT COUNT(*) AS count FROM navex_order_shipment_associations"
      )).rows[0].count
    ),
    0
  );
  assert.deepEqual(
    (await db.execute(
      "SELECT * FROM navex_parcels ORDER BY code"
    )).rows,
    legacyBefore.rows
  );
});

test("Navex migration works without the optional legacy parcel table", async (t) => {
  const db = await createSyntheticDatabase(t, { includeOptional: false });
  const status = await applyPendingMigrations(db);
  await verifyNavexShipmentTracking(db);
  assert.equal(status.find((item) => item.version === 3)?.name, navexShipmentTracking.name);
  assert.equal(
    (await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'navex_parcels'"
    )).rows.length,
    0
  );
  assert.equal(
    Number(
      (await db.execute(
        "SELECT COUNT(*) AS count FROM navex_shipments"
      )).rows[0].count
    ),
    0
  );
  const check = await checkDatabaseReadOnly(db);
  assert.equal(check.ok, true);
  assert.deepEqual(check.errors, []);
  await assert.rejects(
    db.execute({
      sql: "INSERT INTO navex_shipments (code) VALUES (?)",
      args: [null],
    }),
    /NOT NULL constraint failed/
  );
  await assert.rejects(
    db.execute({
      sql: "INSERT INTO navex_shipments (code) VALUES (?)",
      args: [""],
    }),
    /CHECK constraint failed/
  );

  await db.execute({
    sql: `
      INSERT INTO navex_shipments (
        code, price_millimes, provider_status_code, provider_status_label
      ) VALUES (?, ?, ?, ?)
    `,
    args: ["998877665544", 25500, 987654, "État futur inconnu"],
  });
  const unknownStatus = await db.execute({
    sql: "SELECT phone, price_millimes, provider_status_code, provider_status_label FROM navex_shipments WHERE code = ?",
    args: ["998877665544"],
  });
  assert.equal(unknownStatus.rows[0].phone, null);
  assert.equal(Number(unknownStatus.rows[0].price_millimes), 25500);
  assert.equal(Number(unknownStatus.rows[0].provider_status_code), 987654);
  assert.equal(unknownStatus.rows[0].provider_status_label, "État futur inconnu");
  await db.execute({
    sql: "INSERT INTO navex_shipments (code, price_millimes) VALUES (?, ?)",
    args: ["998877665545", 65000],
  });
  assert.equal(
    Number(
      (
        await db.execute({
          sql: "SELECT price_millimes FROM navex_shipments WHERE code = ?",
          args: ["998877665545"],
        })
      ).rows[0].price_millimes
    ),
    65000
  );

  const shipmentColumns = await db.execute("PRAGMA table_info(navex_shipments)");
  const priceMillimes = shipmentColumns.rows.find(
    (column) => String(column.name) === "price_millimes"
  );
  assert.equal(String(priceMillimes?.type).toUpperCase(), "INTEGER");
  assert.equal(
    shipmentColumns.rows.some((column) => String(column.name) === "price"),
    false
  );
  assert.ok(
    shipmentColumns.rows.some((column) => String(column.name) === "last_synced_at")
  );
  const eventColumns = await db.execute("PRAGMA table_info(navex_shipment_events)");
  assert.deepEqual(
    eventColumns.rows.map((column) => String(column.name)),
    [
      "id",
      "shipment_code",
      "dedupe_key",
      "occurred_at",
      "provider_status_code",
      "provider_status_label",
      "motif_category",
      "recorded_at",
    ]
  );
  const eventDefinition = await db.execute(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'navex_shipment_events'"
  );
  assert.match(String(eventDefinition.rows[0].sql), /motif_category/);
  const associationIndexes = await db.execute(
    "PRAGMA index_list(navex_order_shipment_associations)"
  );
  for (const [name, expectedColumns] of [
    [
      "idx_navex_order_shipment_code_status",
      ["shipment_code", "association_status"],
    ],
    [
      "idx_navex_order_shipment_status_order",
      ["association_status", "order_id"],
    ],
  ]) {
    assert.ok(
      associationIndexes.rows.some((index) => String(index.name) === name),
      `${name} is missing`
    );
    const indexColumns = await db.execute(`PRAGMA index_info("${name}")`);
    assert.deepEqual(
      indexColumns.rows.map((column) => String(column.name)),
      expectedColumns,
      `${name} has unexpected columns or order`
    );
  }
  const shipmentIndexes = await db.execute("PRAGMA index_list(navex_shipments)");
  assert.ok(
    shipmentIndexes.rows.some(
      (index) => String(index.name) === "idx_navex_shipments_status_code"
    )
  );
  assert.ok(
    shipmentIndexes.rows.some(
      (index) => String(index.name) === "idx_navex_shipments_last_synced_at"
    )
  );
});

test("legacy backfill refuses duplicate or NULL source codes", async (t) => {
  const db = createClient({ url: "file::memory:", intMode: "bigint" });
  t.after(async () => db.close());
  await db.execute(`
    CREATE TABLE navex_parcels (
      code TEXT,
      phone TEXT NOT NULL
    )
  `);
  await db.execute(
    "INSERT INTO navex_parcels (code, phone) VALUES ('same-code', '11112222'), ('same-code', '22223333'), (NULL, '33334444')"
  );
  await assert.rejects(
    getLegacySourceCount(db),
    /duplicate or NULL codes/
  );
});

test("Navex event and association constraints enforce deduplication and restrict deletes", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute("PRAGMA foreign_keys = ON");
  await applyPendingMigrations(db);
  assert.equal(
    Number((await db.execute("PRAGMA foreign_keys")).rows[0].foreign_keys),
    1
  );

  for (const code of ["345678901234", "456789012345"]) {
    await db.execute({
      sql: "INSERT INTO navex_shipments (code) VALUES (?)",
      args: [code],
    });
  }
  await db.execute({
    sql: `
      INSERT INTO navex_shipment_events (
        shipment_code, dedupe_key, provider_status_code, provider_status_label,
        motif_category
      ) VALUES (?, ?, ?, ?, ?)
    `,
    args: [
      "345678901234",
      "event-1",
      987654,
      "État futur inconnu",
      "non_disponible",
    ],
  });
  await assert.rejects(
    db.execute({
      sql: "UPDATE navex_shipment_events SET provider_status_label = ? WHERE dedupe_key = ?",
      args: ["edited event", "event-1"],
    }),
    /append-only/
  );
  await assert.rejects(
    db.execute({
      sql: "DELETE FROM navex_shipment_events WHERE dedupe_key = ?",
      args: ["event-1"],
    }),
    /append-only/
  );
  for (const category of [
    "disponible_demain",
    "non_disponible",
    "non_conforme",
    "verifier_expediteur",
    "non_serieux",
    "autre",
  ]) {
    await db.execute({
      sql: `
        INSERT INTO navex_shipment_events (
          shipment_code, dedupe_key, motif_category
        ) VALUES (?, ?, ?)
      `,
      args: ["345678901234", `motif-${category}`, category],
    });
  }
  await assert.rejects(
    db.execute({
      sql: `
        INSERT INTO navex_shipment_events (
          shipment_code, dedupe_key, motif_category
        ) VALUES (?, ?, ?)
      `,
      args: ["345678901234", "invalid-motif", "réponse brute du transporteur"],
    }),
    /CHECK constraint failed/
  );
  await assert.rejects(
    db.execute({
      sql: `
        INSERT INTO navex_shipment_events (
          shipment_code, dedupe_key, provider_status_code, provider_status_label,
          motif_category
        ) VALUES (?, ?, ?, ?, ?)
      `,
      args: [
        "345678901234",
        "event-1",
        987654,
        "État futur inconnu",
        "non_disponible",
      ],
    }),
    /UNIQUE constraint failed/
  );
  await assert.rejects(
    db.execute({
      sql: `
        INSERT INTO navex_shipment_events (shipment_code, dedupe_key)
        VALUES (?, ?)
      `,
      args: ["000000000000", "missing-shipment-event"],
    }),
    /FOREIGN KEY constraint failed/
  );

  const association = {
    sql: `
      INSERT INTO navex_order_shipment_associations (
        order_id, shipment_code, association_status,
        associated_by, association_reason
      ) VALUES (?, ?, ?, ?, ?)
    `,
  };
  await db.execute({
    ...association,
    args: [31, "345678901234", "candidate", "admin", "Possible order match"],
  });
  await db.execute({
    ...association,
    args: [31, "456789012345", "candidate", "admin", "Another possible match"],
  });
  await db.execute({
    ...association,
    args: [31, "345678901234", "confirmed", "admin", "Manual reconciliation"],
  });
  await assert.rejects(
    db.execute({
      ...association,
      args: [31, "456789012345", "confirmed", "admin", "Second active shipment"],
    }),
    /UNIQUE constraint failed/
  );
  await assert.rejects(
    db.execute({
      ...association,
      args: [99999, "456789012345", "confirmed", "admin", "Missing order"],
    }),
    /FOREIGN KEY constraint failed/
  );
  await db.execute(`
    INSERT INTO orders (
      name, address, city, governorate, phone, phone2,
      product_id, designation, qty, item_price, delivery_fee, total
    ) VALUES ('Second order', 'A', 'B', 'C', '22223333', '',
      'prod-2', 'Item', 1, 15, 8, 23)
  `);
  await assert.rejects(
    db.execute({
      ...association,
      args: [32, "345678901234", "confirmed", "admin", "Second active order"],
    }),
    /UNIQUE constraint failed/
  );

  await assert.rejects(
    db.execute("DELETE FROM orders WHERE id = 31"),
    /FOREIGN KEY constraint failed/
  );
  await assert.rejects(
    db.execute("DELETE FROM navex_shipments WHERE code = '345678901234'"),
    /FOREIGN KEY constraint failed/
  );
  await db.execute(`
    UPDATE navex_order_shipment_associations
    SET association_status = 'closed',
        closed_at = '2026-10-04 10:00:00',
        closed_by = 'admin',
        closure_reason = 'Reconciled as completed'
    WHERE order_id = 31 AND shipment_code = '345678901234'
  `);
  await db.execute({
    ...association,
    args: [31, "456789012345", "confirmed", "admin", "New reviewed shipment"],
  });
  await db.execute({
    ...association,
    args: [32, "345678901234", "confirmed", "admin", "Reviewed reassignment"],
  });
  await verifyNavexShipmentTracking(db);
});

test("cleanup deletion rolls back completely when shipment association or activity restricts order deletion", async (t) => {
  const db = await createSyntheticDatabase(t);
  await db.execute("PRAGMA foreign_keys = ON");
  await applyPendingMigrations(db);
  await db.execute(
    "INSERT INTO order_edit_log (id, order_id, before_json, after_json) VALUES (1, 31, '{}', '{}')"
  );
  await db.execute(
    "INSERT INTO order_activity (id, order_id, event_type, actor_type) VALUES (1, 31, 'order_updated', 'staff')"
  );
  await db.execute(
    "INSERT INTO navex_shipments (code) VALUES ('567890123456')"
  );
  await db.execute({
    sql: `
      INSERT INTO navex_order_shipment_associations (
        order_id, shipment_code, association_status,
        associated_by, association_reason
      ) VALUES (31, '567890123456', 'confirmed', 'admin', 'Reviewed match')
    `,
  });
  const tables = [
    "orders",
    "order_items",
    "order_edit_log",
    "order_activity",
    "navex_order_shipment_associations",
  ];
  const before = {};
  for (const table of tables) {
    before[table] = Number(
      (await db.execute(`SELECT COUNT(*) AS count FROM "${table}"`)).rows[0]
        .count
    );
  }

  const tx = await db.transaction("write");
  let deletionError;
  try {
    await tx.execute({
      sql: "DELETE FROM order_edit_log WHERE order_id = ?",
      args: [31],
    });
    await tx.execute({
      sql: "DELETE FROM order_items WHERE order_id = ?",
      args: [31],
    });
    await tx.execute({
      sql: "DELETE FROM orders WHERE id = ?",
      args: [31],
    });
    await tx.commit();
  } catch (error) {
    deletionError = error;
    await tx.rollback();
  }
  assert.match(String(deletionError), /FOREIGN KEY constraint failed/);
  for (const table of tables) {
    assert.equal(
      Number(
        (await db.execute(`SELECT COUNT(*) AS count FROM "${table}"`)).rows[0]
          .count
      ),
      before[table],
      `${table} rows changed despite rollback`
    );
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

test("migration token diagnostics report format without exposing values", () => {
  const validToken = "synthetic.token_123~+/==";
  const diagnostics = inspectMigrationAuthToken(validToken);

  assert.deepEqual(diagnostics, {
    present: true,
    length: validToken.length,
    hasBearerPrefix: false,
    hasLeadingOrTrailingWhitespace: false,
    hasWhitespace: false,
    hasControlCharacters: false,
    asciiOnly: true,
    bearerTokenCharactersOnly: true,
    valid: true,
  });
  assert.equal(JSON.stringify(diagnostics).includes(validToken), false);

  const invalidTokens = [
    ["empty", "", "present", false],
    ["Bearer prefix", "Bearer synthetic-token", "hasBearerPrefix", true],
    [
      "surrounding whitespace",
      " synthetic-token",
      "hasLeadingOrTrailingWhitespace",
      true,
    ],
    ["newline", "synthetic-token\r\n", "hasControlCharacters", true],
    ["non-ASCII", "synthetic\u200btoken", "asciiOnly", false],
    ["invalid punctuation", "synthetic*token", "bearerTokenCharactersOnly", false],
  ];
  for (const [label, token, failedCheck, expected] of invalidTokens) {
    const result = inspectMigrationAuthToken(token);
    assert.equal(result.valid, false, label);
    assert.equal(result[failedCheck], expected, label);
    if (token) assert.equal(JSON.stringify(result).includes(token), false, label);
  }
});

test("remote target rejects malformed auth tokens before client creation", () => {
  assert.throws(
    () =>
      resolveMigrationTarget(
        {
          MIGRATION_DATABASE_URL: "https://db-example.turso.io",
          MIGRATION_AUTH_TOKEN: "synthetic token",
        },
        ["--remote", "--expect-host", "db-example.turso.io"]
      ),
    /invalid formatting.*token-check/
  );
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

test("safe error diagnostics report bounded DNS, TLS, and socket cause details", () => {
  const socketError = Object.assign(new Error("socket details"), {
    code: "ECONNRESET",
    syscall: "read",
  });
  socketError.cause = Object.assign(new Error("beyond diagnostic limit"), {
    code: "EPIPE",
    syscall: "write",
  });
  const tlsError = Object.assign(new Error("certificate details"), {
    code: "CERT_HAS_EXPIRED",
    syscall: "connect",
    cause: socketError,
  });
  const dnsError = Object.assign(new Error("resolver details"), {
    code: "ENOTFOUND",
    syscall: "getaddrinfo",
    cause: tlsError,
  });
  const error = new TypeError("fetch failed", { cause: dnsError });

  const diagnostics = formatSafeErrorCauseChain(error, {});

  assert.equal(diagnostics.length, 4);
  assert.match(diagnostics[0], /name=TypeError message="fetch failed" type=fetch/);
  assert.match(
    diagnostics[1],
    /message="resolver details" code=ENOTFOUND syscall=getaddrinfo type=dns/
  );
  assert.match(
    diagnostics[2],
    /message="certificate details" code=CERT_HAS_EXPIRED syscall=connect type=tls/
  );
  assert.match(
    diagnostics[3],
    /message="socket details" code=ECONNRESET syscall=read type=socket/
  );
  assert.ok(
    diagnostics.every((line) => !line.includes("beyond diagnostic limit"))
  );
  assert.deepEqual(formatSafeErrorCauseChain(new Error("normal failure"), {}), []);
});

test("safe error output redacts URLs, authorization values, and secret-like fields", () => {
  const env = {
    MIGRATION_DATABASE_URL: "https://db.example.invalid",
    MIGRATION_AUTH_TOKEN: "synthetic-secret-token",
  };
  const cause = Object.assign(
    new Error(
      `Authorization: Bearer ${env.MIGRATION_AUTH_TOKEN} ${env.MIGRATION_DATABASE_URL}`
    ),
    {
      code: env.MIGRATION_AUTH_TOKEN,
      syscall: "connect",
    }
  );
  const error = new Error(
    `Request failed for ${env.MIGRATION_DATABASE_URL}; Authorization: Basic ${env.MIGRATION_AUTH_TOKEN}`,
    { cause }
  );
  const message = safeMigrationErrorMessage(error, env);
  const diagnostics = formatSafeErrorCauseChain(error, env).join("\n");
  const output = `${message}\n${diagnostics}`;

  assert.equal(output.includes(env.MIGRATION_DATABASE_URL), false);
  assert.equal(output.includes(env.MIGRATION_AUTH_TOKEN), false);
  assert.doesNotMatch(output, /Authorization|Bearer|Basic/);
  assert.match(
    diagnostics,
    /name=Error message="\[redacted-header\]" syscall=connect type=other/
  );
  assert.match(diagnostics, /message="\[redacted-header\]"/);
  assert.doesNotMatch(diagnostics, /code=/);
});

test("safe error diagnostics truncate sanitized messages", () => {
  const longCause = new Error("x".repeat(300));
  const error = new Error("fetch failed", { cause: longCause });

  const diagnostics = formatSafeErrorCauseChain(error, {});
  const boundedMessage = `${"x".repeat(157)}...`;

  assert.equal(diagnostics.length, 2);
  assert.ok(diagnostics[1].includes(`message=${JSON.stringify(boundedMessage)}`));
  assert.equal(boundedMessage.length, 160);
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
    "0003_navex_shipment_tracking",
  ]);
  assert.ok(plan[1].sql.some((sql) => sql.includes("legacy_unknown")));
  assert.ok(plan[2].sql.includes("ALTER TABLE orders ADD COLUMN archived_at TEXT"));
  assert.ok(plan[2].sql.some((sql) => sql.includes("idx_orders_archived_at")));
  assert.ok(
    plan[3].sql.some((sql) => sql.includes("navex_shipment_events"))
  );
  const target = resolveMigrationTarget(
    {
      MIGRATION_DATABASE_URL: "file:./synthetic.db",
      TURSO_DATABASE_URL: "libsql://ignored.invalid",
    },
    []
  );
  assert.equal(target.kind, "local");
});
