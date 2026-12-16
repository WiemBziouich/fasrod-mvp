import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createClient } from "@libsql/client";
import {
  getPendingShipmentsWithFetch,
} from "../lib/navex/client-core.mjs";
import {
  importPendingShipmentsWithDb,
} from "../lib/navex-pending-import-core.mjs";
import {
  indexes,
  tables,
} from "../scripts/migrations/0003_navex_shipment_tracking.mjs";

const FIXTURE_DIRECTORY = new URL("./fixtures/", import.meta.url);
const fixedNow = new Date("2026-12-16T10:00:00.000Z");

async function fixture(name) {
  const contents = await readFile(new URL(name, FIXTURE_DIRECTORY), "utf8");
  return JSON.parse(contents);
}

async function createDatabase(t) {
  const db = createClient({ url: "file::memory:" });
  await db.execute("PRAGMA foreign_keys = ON");
  for (const table of tables) await db.execute(table.sql);
  for (const index of indexes) await db.execute(index.sql);
  t.after(() => db.close());
  return db;
}

async function shipmentRows(db) {
  const result = await db.execute(`
    SELECT code, designation, price_millimes, phone, phone2, parcel_date,
      provider_status_code, provider_status_label, provider_status_at,
      pending_first_seen_at, pending_last_seen_at, last_tracking_at,
      last_history_at, sync_generation, created_at, updated_at
    FROM navex_shipments
    ORDER BY code
  `);
  return result.rows;
}

test("imports verified pending fields and leaves shipments unassociated", async (t) => {
  const db = await createDatabase(t);
  const payload = await fixture("navex-pending-valid.json");

  const result = await importPendingShipmentsWithDb(db, payload, {
    now: fixedNow,
  });

  assert.equal(result.imported, 2);
  assert.equal(result.alreadyExisted, 0);
  assert.equal(result.rejected, 0);
  assert.equal(result.totalMismatch, false);
  assert.deepEqual(result.records[0].warnings, ["price_unit_unverified"]);
  const rows = await shipmentRows(db);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].code, "NVX-TEST-001");
  assert.equal(rows[0].designation, "Fixture item");
  assert.equal(rows[0].price_millimes, null);
  assert.equal(rows[0].pending_first_seen_at, fixedNow.toISOString());
  assert.equal(rows[0].pending_last_seen_at, fixedNow.toISOString());
  assert.equal(rows[0].provider_status_code, null);
  assert.equal(rows[0].provider_status_label, null);
  assert.equal(rows[1].phone, null);
  assert.equal(rows[1].phone2, null);
  assert.equal(rows[1].parcel_date, null);

  const associations = await db.execute(
    "SELECT COUNT(*) AS count FROM navex_order_shipment_associations"
  );
  assert.equal(Number(associations.rows[0].count), 0);
});

test("accepts a shipment when optional provider fields are absent", async (t) => {
  const db = await createDatabase(t);
  const payload = await fixture("navex-pending-missing-fields.json");

  const result = await importPendingShipmentsWithDb(db, payload, {
    now: fixedNow,
  });

  assert.equal(result.imported, 1);
  const row = (await shipmentRows(db))[0];
  assert.equal(row.code, "NVX-TEST-MISSING");
  assert.equal(row.designation, null);
  assert.equal(row.price_millimes, null);
  assert.equal(row.phone, null);
  assert.equal(row.phone2, null);
  assert.equal(row.parcel_date, null);
});

test("does not infer undocumented contact or parcel-date field names", async (t) => {
  const db = await createDatabase(t);
  const result = await importPendingShipmentsWithDb(
    db,
    {
      status: 1,
      total: 1,
      colis: [
        {
          code_barre: "NVX-TEST-UNVERIFIED",
          phone: "55500004",
          tel: "55500005",
          phone2: "55500006",
          tel2: "55500007",
          parcel_date: "2026-12-15",
          date: "2026-12-15",
        },
      ],
    },
    { now: fixedNow }
  );

  assert.equal(result.imported, 1);
  const row = (await shipmentRows(db))[0];
  assert.equal(row.phone, null);
  assert.equal(row.phone2, null);
  assert.equal(row.parcel_date, null);
});

test("rejects malformed envelopes without writing to the database", async (t) => {
  const db = await createDatabase(t);
  const payload = await fixture("navex-pending-malformed.json");

  await assert.rejects(
    importPendingShipmentsWithDb(db, payload, { now: fixedNow }),
    { message: "navex_bad_response" }
  );
  assert.deepEqual(await shipmentRows(db), []);
});

test("reports invalid records safely and continues importing valid records", async (t) => {
  const db = await createDatabase(t);
  const payload = {
    status: 1,
    total: 4,
    colis: [
      null,
      { code_barre: 23, designation: "Synthetic name" },
      { code_barre: "   ", phone: "55500001" },
      { code_barre: "NVX-TEST-VALID" },
    ],
  };

  const result = await importPendingShipmentsWithDb(db, payload, {
    now: fixedNow,
  });

  assert.equal(result.imported, 1);
  assert.equal(result.rejected, 3);
  assert.deepEqual(
    result.records.map((record) => record.reason),
    ["invalid_record", "invalid_code", "invalid_code", undefined]
  );
  assert.doesNotMatch(JSON.stringify(result), /Synthetic name|55500001/);
  assert.equal((await shipmentRows(db)).length, 1);
});

test("deduplicates response codes and reports a total mismatch", async (t) => {
  const db = await createDatabase(t);
  const payload = await fixture("navex-pending-duplicates.json");

  const result = await importPendingShipmentsWithDb(db, payload, {
    now: fixedNow,
  });

  assert.equal(result.totalMismatch, true);
  assert.equal(result.declaredTotal, 3);
  assert.equal(result.received, 2);
  assert.equal(result.imported, 1);
  assert.equal(result.alreadyExisted, 1);
  assert.equal(result.records[1].reason, "duplicate_code_in_response");
  assert.equal((await shipmentRows(db)).length, 1);
  assert.equal((await shipmentRows(db))[0].designation, "First record");
});

test("rerunning an identical payload refreshes only pending observation time", async (t) => {
  const db = await createDatabase(t);
  const payload = await fixture("navex-pending-valid.json");
  await importPendingShipmentsWithDb(db, payload, { now: fixedNow });
  const before = await shipmentRows(db);
  const later = new Date("2026-12-17T10:00:00.000Z");

  const result = await importPendingShipmentsWithDb(db, payload, {
    now: later,
  });

  assert.equal(result.imported, 0);
  assert.equal(result.alreadyExisted, 2);
  const after = await shipmentRows(db);
  assert.equal(after.length, before.length);
  for (let index = 0; index < before.length; index += 1) {
    assert.equal(after[index].pending_first_seen_at, before[index].pending_first_seen_at);
    assert.equal(after[index].pending_last_seen_at, later.toISOString());
    assert.equal(after[index].updated_at, later.toISOString());
    assert.equal(after[index].designation, before[index].designation);
    assert.equal(after[index].price_millimes, before[index].price_millimes);
  }
});

test("first pending observation initializes timestamps on an existing legacy shipment", async (t) => {
  const db = await createDatabase(t);
  await db.execute(
    "INSERT INTO navex_shipments (code, legacy_state) VALUES (?, ?)",
    ["NVX-LEGACY-PENDING", "pending"]
  );

  const result = await importPendingShipmentsWithDb(
    db,
    {
      status: 1,
      total: 1,
      colis: [{ code_barre: "NVX-LEGACY-PENDING" }],
    },
    { now: fixedNow }
  );

  assert.equal(result.alreadyExisted, 1);
  const row = (await shipmentRows(db))[0];
  assert.equal(row.pending_first_seen_at, fixedNow.toISOString());
  assert.equal(row.pending_last_seen_at, fixedNow.toISOString());
});

test("pending import updates only non-tracking data on a shipment with newer tracking", async (t) => {
  const db = await createDatabase(t);
  await db.execute({
    sql: `
      INSERT INTO navex_shipments (
        code, designation, price_millimes, phone, provider_status_code,
        provider_status_label, provider_status_at, last_synced_at,
        legacy_state, legacy_state_raw, legacy_state_changed_at, motif,
        pending_first_seen_at, pending_last_seen_at, last_tracking_at,
        last_history_at, sync_generation
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    args: [
      "NVX-TRACKING-NEWER",
      "Old designation",
      1000,
      "55500002",
      8,
      "Recently delivered",
      "2026-12-16T09:55:00.000Z",
      "2026-12-16T09:56:00.000Z",
      "delivered",
      "Delivered",
      "2026-12-16T09:55:00.000Z",
      "recent tracking reason",
      "2026-12-15T10:00:00.000Z",
      "2026-12-16T09:00:00.000Z",
      "2026-12-16T09:55:00.000Z",
      "2026-12-16T09:55:00.000Z",
      4,
    ],
  });
  await db.execute({
    sql: `
      INSERT INTO navex_shipment_events (
        shipment_code, dedupe_key, occurred_at, provider_status_code,
        provider_status_label
      ) VALUES (?, ?, ?, ?, ?)
    `,
    args: [
      "NVX-TRACKING-NEWER",
      "tracking-event-1",
      "2026-12-16T09:55:00.000Z",
      8,
      "Recently delivered",
    ],
  });
  const eventsBefore = await db.execute(
    "SELECT * FROM navex_shipment_events ORDER BY id"
  );

  const result = await importPendingShipmentsWithDb(
    db,
    {
      status: 1,
      total: 1,
      colis: [
        {
          code_barre: "NVX-TRACKING-NEWER",
          designation: "Updated designation",
          prix: 2,
          provider_status_code: 1,
          provider_status_label: "Pending",
          last_tracking_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    },
    { now: fixedNow }
  );

  assert.equal(result.alreadyExisted, 1);
  const row = (await shipmentRows(db))[0];
  assert.equal(row.designation, "Updated designation");
  assert.equal(Number(row.price_millimes), 1000);
  assert.deepEqual(result.records[0].warnings, ["price_unit_unverified"]);
  assert.equal(row.phone, "55500002");
  assert.equal(Number(row.provider_status_code), 8);
  assert.equal(row.provider_status_label, "Recently delivered");
  assert.equal(row.last_tracking_at, "2026-12-16T09:55:00.000Z");
  assert.equal(row.last_history_at, "2026-12-16T09:55:00.000Z");
  assert.equal(Number(row.sync_generation), 4);
  assert.equal(row.pending_first_seen_at, "2026-12-15T10:00:00.000Z");
  assert.equal(row.pending_last_seen_at, fixedNow.toISOString());
  assert.deepEqual(
    (await db.execute("SELECT * FROM navex_shipment_events ORDER BY id")).rows,
    eventsBefore.rows
  );
  assert.equal(
    Number(
      (
        await db.execute(
          "SELECT COUNT(*) AS count FROM navex_order_shipment_associations"
        )
      ).rows[0].count
    ),
    0
  );
});

test("rolls back the complete batch when a write fails", async (t) => {
  const db = await createDatabase(t);
  await db.execute(`
    CREATE TRIGGER reject_second_pending_shipment
    BEFORE INSERT ON navex_shipments
    WHEN NEW.code = 'NVX-TEST-FAIL'
    BEGIN
      SELECT RAISE(ABORT, 'fixture failure');
    END
  `);

  await assert.rejects(
    importPendingShipmentsWithDb(
      db,
      {
        status: 1,
        total: 2,
        colis: [
          { code_barre: "NVX-TEST-WOULD-ROLLBACK" },
          { code_barre: "NVX-TEST-FAIL" },
        ],
      },
      { now: fixedNow }
    ),
    {
      message:
        "navex_import_batch_failed: batch 1 of 1 failed (response records 1-2); this batch was rolled back, earlier batches may have committed, and later batches were not attempted.",
    }
  );
  assert.deepEqual(await shipmentRows(db), []);
});

test("reports a failed second batch and leaves later batches unattempted", async (t) => {
  const db = await createDatabase(t);
  await db.execute(`
    CREATE TRIGGER reject_second_batch_pending_shipment
    BEFORE INSERT ON navex_shipments
    WHEN NEW.code = 'NVX-TEST-BATCH-2-FAIL'
    BEGIN
      SELECT RAISE(ABORT, 'fixture failure');
    END
  `);
  let batchCalls = 0;
  const database = {
    batch(statements, mode) {
      batchCalls += 1;
      return db.batch(statements, mode);
    },
    transaction() {
      throw new Error("interactive transactions must not be used");
    },
  };
  const colis = Array.from({ length: 101 }, (_, index) => ({
    code_barre:
      index === 54
        ? "NVX-TEST-BATCH-2-FAIL"
        : `NVX-TEST-BATCH-${String(index + 1).padStart(3, "0")}`,
  }));

  await assert.rejects(
    importPendingShipmentsWithDb(
      database,
      { status: 1, total: colis.length, colis },
      { now: fixedNow }
    ),
    (error) => {
      assert.equal(error.code, "navex_import_batch_failed");
      assert.equal(error.batchNumber, 2);
      assert.equal(error.batchCount, 3);
      assert.equal(error.firstResponseRecord, 51);
      assert.equal(error.lastResponseRecord, 100);
      assert.match(error.message, /batch 2 of 3 failed/);
      assert.doesNotMatch(error.message, /fixture failure|NVX-TEST/);
      return true;
    }
  );

  assert.equal(batchCalls, 2);
  const persisted = await db.execute(
    "SELECT COUNT(*) AS count FROM navex_shipments"
  );
  assert.equal(Number(persisted.rows[0].count), 50);
  const failedBatchRows = await db.execute(`
    SELECT COUNT(*) AS count FROM navex_shipments
    WHERE code LIKE 'NVX-TEST-BATCH-%'
  `);
  assert.equal(Number(failedBatchRows.rows[0].count), 50);
});

test("requests pending shipments using the existing form-encoded Navex convention", async () => {
  const payload = await fixture("navex-pending-valid.json");
  const calls = [];
  const result = await getPendingShipmentsWithFetch(
    "synthetic-token",
    async (url, options) => {
      calls.push({ url: String(url), options });
      return {
        ok: true,
        status: 200,
        json: async () => payload,
      };
    }
  );

  assert.deepEqual(result, payload);
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://app.navex.tn/api/synthetic-token/v1/post.php"
  );
  assert.equal(calls[0].options.method, "POST");
  assert.equal(
    calls[0].options.headers["Content-Type"],
    "application/x-www-form-urlencoded"
  );
  assert.equal(calls[0].options.body, "getattente=1");
});
