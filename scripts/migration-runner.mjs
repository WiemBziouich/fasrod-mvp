import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isIP } from "node:net";
import { fileURLToPath } from "node:url";
import { LEGACY_BASELINE_ADOPTION } from "./legacy-baseline-adoption.mjs";
import * as baseline from "./migrations/0000_baseline.mjs";
import * as foundation from "./migrations/0001_central_order_foundation.mjs";
import * as archival from "./migrations/0002_order_archival.mjs";
import * as navexShipmentTracking from "./migrations/0003_navex_shipment_tracking.mjs";
import * as navexManifestSync from "./migrations/0004_navex_manifest_sync.mjs";
import * as productSortOrder from "./migrations/0005_product_sort_order.mjs";
import * as productPromotions from "./migrations/0006_product_promotions.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MIGRATION_DIRECTORY = resolve(SCRIPT_DIR, "migrations");
const MIGRATION_REGISTRY = new Map([
  ["0000_baseline.mjs", baseline],
  ["0001_central_order_foundation.mjs", foundation],
  ["0002_order_archival.mjs", archival],
  ["0003_navex_shipment_tracking.mjs", navexShipmentTracking],
  ["0004_navex_manifest_sync.mjs", navexManifestSync],
  ["0005_product_sort_order.mjs", productSortOrder],
  ["0006_product_promotions.mjs", productPromotions],
]);
const MIGRATIONS = discoverMigrations(
  MIGRATION_DIRECTORY,
  MIGRATION_REGISTRY
);
const BASELINE_VERSION = baseline.version;
const COMPATIBLE_BASELINE_CHECKSUMS = new Set([
  "331cb3083e08913bbec574cb30a31a8d13c1e68861c6866f5eba3774a9ae4891",
]);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function discoverMigrations(directory, registry) {
  if (!(registry instanceof Map)) {
    throw new Error("Migration registry must be a Map keyed by migration filename.");
  }
  const entries = readdirSync(directory, { withFileTypes: true });
  const parsedEntries = entries.map((entry) => {
    if (!entry.isFile()) {
      throw new Error(`Unexpected non-file entry in migration directory: ${entry.name}.`);
    }
    const match = /^(\d{4})_([a-z][a-z0-9_]*)\.mjs$/.exec(entry.name);
    if (!match) {
      throw new Error(`Invalid migration filename: ${entry.name}.`);
    }
    return {
      filename: entry.name,
      versionFromFilename: Number(match[1]),
      nameFromFilename: `${match[1]}_${match[2]}`,
    };
  });

  const filenameVersions = new Map();
  for (const entry of parsedEntries) {
    const previous = filenameVersions.get(entry.versionFromFilename);
    if (previous) {
      throw new Error(
        `Duplicate migration version ${entry.versionFromFilename} in ${previous} and ${entry.filename}.`
      );
    }
    filenameVersions.set(entry.versionFromFilename, entry.filename);
  }

  const discovered = parsedEntries.map((entry) => {
    const migration = registry.get(entry.filename);
    if (!migration) {
      throw new Error(`Unregistered migration file: ${entry.filename}.`);
    }
    if (
      !Number.isSafeInteger(migration.version) ||
      migration.version < 0 ||
      migration.version > 9999
    ) {
      throw new Error(
        `${entry.filename}: metadata version must be an integer from 0 to 9999.`
      );
    }
    if (
      typeof migration.name !== "string" ||
      !/^\d{4}_[a-z][a-z0-9_]*$/.test(migration.name)
    ) {
      throw new Error(`${entry.filename}: metadata name is invalid.`);
    }
    if (
      migration.version !== entry.versionFromFilename ||
      migration.name !== entry.nameFromFilename
    ) {
      throw new Error(
        `${entry.filename}: filename version/name does not match migration metadata (${String(migration.version)}_${String(migration.name)}).`
      );
    }
    if (
      typeof migration.description !== "string" ||
      !migration.description.trim() ||
      typeof migration.baseline !== "boolean" ||
      !Array.isArray(migration.planSql) ||
      !migration.planSql.every((statement) => typeof statement === "string")
    ) {
      throw new Error(`${entry.filename}: migration metadata is incomplete or invalid.`);
    }
    return migration;
  });

  const registeredFiles = new Set(registry.keys());
  const discoveredFiles = new Set(parsedEntries.map((entry) => entry.filename));
  const missingFiles = [...registeredFiles].filter(
    (filename) => !discoveredFiles.has(filename)
  );
  if (missingFiles.length) {
    throw new Error(
      `Registered migration file(s) are missing: ${missingFiles.sort().join(", ")}.`
    );
  }

  discovered.sort((left, right) => left.version - right.version);
  const names = new Set();
  for (let index = 0; index < discovered.length; index += 1) {
    const migration = discovered[index];
    if (names.has(migration.name)) {
      throw new Error(`Duplicate migration name: ${migration.name}.`);
    }
    names.add(migration.name);
    if (migration.version !== index) {
      throw new Error(
        `Migration sequence must be contiguous from 0000; expected version ${index}, found ${migration.version}.`
      );
    }
    if (migration.baseline !== (migration.version === 0)) {
      throw new Error(
        `${migration.name}: only version 0000 may be marked as the baseline.`
      );
    }
  }
  if (!discovered.length || discovered[0].version !== 0) {
    throw new Error("Migration set must contain the 0000 baseline.");
  }
  return discovered;
}

function assertMigrationDirectoryIsCurrent() {
  discoverMigrations(MIGRATION_DIRECTORY, MIGRATION_REGISTRY);
}

function quoteIdentifier(identifier) {
  if (!IDENTIFIER.test(identifier)) {
    throw new Error(`Unsupported database identifier in schema: ${identifier}`);
  }
  return `"${identifier}"`;
}

function normalizeDefault(value) {
  return value == null
    ? null
    : String(value).toLowerCase().replace(/\s+/g, "");
}

function tableMap(rows) {
  return new Map(rows.map((row) => [String(row.name), row]));
}

async function getTables(db) {
  const result = await db.execute(`
    SELECT name, type, sql
    FROM sqlite_master
    WHERE type IN ('table', 'view')
  `);
  return tableMap(result.rows);
}

async function getColumns(db, table) {
  const result = await db.execute(
    `PRAGMA table_info(${quoteIdentifier(table)})`
  );
  return result.rows;
}

function checkColumnShape(tableName, columns, expectedColumns) {
  const actual = new Map(columns.map((column) => [String(column.name), column]));
  const errors = [];
  for (const [name, expected] of Object.entries(expectedColumns)) {
    const column = actual.get(name);
    if (!column) {
      errors.push(`${tableName}.${name}: missing column`);
      continue;
    }
    const expectedTypes = Array.isArray(expected[0]) ? expected[0] : [expected[0]];
    if (!expectedTypes.includes(String(column.type ?? "").toUpperCase())) {
      errors.push(
        `${tableName}.${name}: expected type ${expectedTypes.join(" or ")}, found ${String(column.type ?? "(none)")}`
      );
    }
    if (Number(column.notnull) !== expected[1]) {
      errors.push(
        `${tableName}.${name}: expected NOT NULL=${expected[1]}, found ${Number(column.notnull)}`
      );
    }
    if (expected.length > 2 && Number(column.pk ?? 0) !== expected[2]) {
      errors.push(
        `${tableName}.${name}: expected primary-key position ${expected[2]}, found ${Number(column.pk ?? 0)}`
      );
    }
    if (expected.length > 3) {
      const actualDefault = normalizeDefault(column.dflt_value);
      const acceptedDefaults = expected.slice(3).map(normalizeDefault);
      if (!acceptedDefaults.includes(actualDefault)) {
        errors.push(
          `${tableName}.${name}: incompatible default (expected ${acceptedDefaults.join(" or ")}, found ${actualDefault ?? "(none)"})`
        );
      }
    }
  }
  return errors;
}

async function getIndexes(db, table) {
  const result = await db.execute(
    `PRAGMA index_list(${quoteIdentifier(table)})`
  );
  return result.rows;
}

async function indexColumns(db, name) {
  const result = await db.execute(
    `PRAGMA index_info(${quoteIdentifier(name)})`
  );
  return result.rows.map((row) => String(row.name));
}

async function indexKeyParts(db, name) {
  const result = await db.execute(
    `PRAGMA index_xinfo(${quoteIdentifier(name)})`
  );
  return result.rows
    .filter((row) => Number(row.key ?? 1) === 1)
    .map((row) => ({
      name: row.name == null ? null : String(row.name),
      descending: Number(row.desc ?? 0),
      collation: String(row.coll ?? "BINARY").toUpperCase(),
    }));
}

async function getForeignKeys(db, table) {
  const result = await db.execute(
    `PRAGMA foreign_key_list(${quoteIdentifier(table)})`
  );
  return result.rows.map((row) => ({
    from: String(row.from),
    table: String(row.table),
    to: String(row.to),
    onUpdate: String(row.on_update).toUpperCase(),
    onDelete: String(row.on_delete).toUpperCase(),
  }));
}

function normalizeSql(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[\s"`\[\]]/g, "");
}

function extractCheckExpressions(createSql) {
  const sql = String(createSql ?? "");
  const checks = [];
  const matcher = /\bcheck\s*\(/gi;
  let match;
  while ((match = matcher.exec(sql))) {
    const open = matcher.lastIndex - 1;
    let depth = 0;
    let quote = null;
    let close = -1;
    for (let index = open; index < sql.length; index += 1) {
      const character = sql[index];
      if (quote) {
        if (character === quote) {
          if (quote === "'" && sql[index + 1] === "'") {
            index += 1;
          } else {
            quote = null;
          }
        }
        continue;
      }
      if (character === "'" || character === '"' || character === "`") {
        quote = character;
      } else if (character === "(") {
        depth += 1;
      } else if (character === ")") {
        depth -= 1;
        if (depth === 0) {
          close = index;
          break;
        }
      }
    }
    if (close < 0) {
      throw new Error("Could not inspect an existing CHECK constraint.");
    }
    checks.push(normalizeSql(sql.slice(open + 1, close)));
    matcher.lastIndex = close + 1;
  }
  return checks;
}

async function uniqueConstraintColumns(db, table, columns) {
  const primaryKeyColumns = columns
    .filter((column) => Number(column.pk ?? 0) > 0)
    .sort((left, right) => Number(left.pk) - Number(right.pk))
    .map((column) => String(column.name));
  const indexes = await getIndexes(db, table);
  const unique = [];
  for (const index of indexes) {
    if (Number(index.unique) !== 1) continue;
    const name = String(index.name);
    const parts = await indexKeyParts(db, name);
    const names = parts.map((part) => part.name);
    const isPrimaryKey =
      String(index.origin ?? "") === "pk" ||
      (primaryKeyColumns.length > 0 &&
        names.join(",") === primaryKeyColumns.join(","));
    if (isPrimaryKey) continue;
    unique.push({
      columns: names,
      partial: Number(index.partial ?? 0),
    });
  }
  return unique;
}

function sameStringArray(left, right) {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

async function validateUniqueConstraints(
  db,
  table,
  expected,
  columns,
  allowedPartial = []
) {
  const actual = await uniqueConstraintColumns(db, table, columns);
  const unmatched = [...actual];
  for (const expectedColumns of expected ?? []) {
    const index = unmatched.findIndex(
      (item) =>
        item.partial === 0 &&
        sameStringArray(item.columns, expectedColumns)
    );
    if (index < 0) {
      throw new Error(
        `${table}: required UNIQUE constraint is missing on (${expectedColumns.join(", ")}).`
      );
    }
    unmatched.splice(index, 1);
  }
  for (const allowedColumns of allowedPartial) {
    const index = unmatched.findIndex(
      (item) =>
        item.partial === 1 &&
        sameStringArray(item.columns, allowedColumns)
    );
    if (index >= 0) unmatched.splice(index, 1);
  }
  if (unmatched.length) {
    throw new Error(
      `${table}: unexpected UNIQUE constraint on (${unmatched[0].columns.join(", ")}).`
    );
  }
}

function foreignKeyMatches(actual, expected) {
  return actual.some(
    (key) =>
      key.from === expected[0] &&
      key.table === expected[1] &&
      key.to === expected[2] &&
      key.onUpdate === "NO ACTION" &&
      key.onDelete === expected[3]
  );
}

async function verifyExpectedIndex(db, index, presentTables, errors) {
  if (!presentTables.has(index[1])) return;
  const indexes = await getIndexes(db, index[1]);
  const actual = indexes.find((row) => String(row.name) === index[0]);
  if (!actual) {
    errors.push(`index ${index[0]}: missing on ${index[1]}`);
    return;
  }
  const actualColumns = await indexColumns(db, index[0]);
  const keyParts = await indexKeyParts(db, index[0]);
  const expectedUnique = index[3] ? 1 : 0;
  if (
    Number(actual.unique) !== expectedUnique ||
    Number(actual.partial ?? 0) !== 0 ||
    actualColumns.join(",") !== index[2].join(",") ||
    keyParts.some(
      (part, position) =>
        part.name !== index[2][position] ||
        part.descending !== 0 ||
        part.collation !== "BINARY"
    )
  ) {
    errors.push(
      `index ${index[0]}: incompatible definition; expected ${index[2].join(",")} (unique=${expectedUnique})`
    );
  }
}

export async function inspectBaselineSchema(db) {
  const tables = await getTables(db);
  const errors = [];
  const presentTables = new Set();
  for (const [tableName, signature] of Object.entries(baseline.expectedTables)) {
    const table = tables.get(tableName);
    if (!table) {
      if (signature.required) errors.push(`table ${tableName}: missing required table`);
      continue;
    }
    if (String(table.type) !== "table") {
      errors.push(`table ${tableName}: expected table, found ${String(table.type)}`);
      continue;
    }
    presentTables.add(tableName);
    errors.push(
      ...checkColumnShape(
        tableName,
        await getColumns(db, tableName),
        signature.columns
      )
    );
    const columns = await getColumns(db, tableName);
    const presentColumns = new Map(
      columns.map((column) => [String(column.name), column])
    );
    errors.push(
      ...checkColumnShape(
        tableName,
        columns,
        Object.fromEntries(
          Object.entries(signature.optionalColumns ?? {}).filter(
            ([name]) => presentColumns.has(name)
          )
        )
      )
    );
    const knownColumns = new Set([
      ...Object.keys(signature.columns),
      ...Object.keys(signature.optionalColumns ?? {}),
    ]);
    for (const column of columns) {
      if (
        !knownColumns.has(String(column.name)) &&
        Number(column.notnull) === 1 &&
        column.dflt_value == null &&
        Number(column.pk ?? 0) === 0
      ) {
        errors.push(
          `${tableName}.${String(column.name)}: unexpected required column has no default`
        );
      }
    }
    const createSql = String(table.sql ?? "");
    const actualChecks = extractCheckExpressions(createSql);
    const expectedChecks = baseline.expectedChecks[tableName] ?? [];
    for (const expected of expectedChecks) {
      const expression = normalizeSql(expected.expression);
      if (!expected.optional && !actualChecks.includes(expression)) {
        errors.push(`${tableName}: required CHECK constraint is missing`);
      }
    }
    const allowedChecks = new Set(
      expectedChecks.map((item) => normalizeSql(item.expression))
    );
    if (actualChecks.some((check) => !allowedChecks.has(check))) {
      errors.push(`${tableName}: incompatible or unexpected CHECK constraint`);
    }
    try {
      await validateUniqueConstraints(
        db,
        tableName,
        baseline.expectedUniqueConstraints[tableName] ?? [],
        columns
      );
    } catch (error) {
      if (db.closed === true) throw error;
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  for (const index of baseline.expectedIndexes) {
    await verifyExpectedIndex(db, index, presentTables, errors);
  }
  for (const [table, expectedSpec] of Object.entries(baseline.expectedForeignKeys)) {
    if (!presentTables.has(table)) continue;
    const actualKeys = await getForeignKeys(db, table);
    const alternatives = expectedSpec.alternatives ?? [expectedSpec];
    const matchesAlternative = alternatives.some(
      (expectedKeys) =>
        actualKeys.length === expectedKeys.length &&
        expectedKeys.every((expected) =>
          actualKeys.some((actual) =>
            foreignKeyMatches([actual], expected)
          )
        )
    );
    if (!matchesAlternative) {
      errors.push(
        `${table}: foreign keys do not match a supported application schema variant`
      );
    }
  }
  if (errors.length) {
    throw new Error(
      `Legacy schema preflight failed:\n- ${errors.join("\n- ")}`
    );
  }
  return { tables, presentTables };
}

function canonicalValue(value) {
  if (value === null) return ["null", ""];
  if (value instanceof Uint8Array) {
    return ["blob", Buffer.from(value).toString("base64")];
  }
  if (typeof value === "bigint") return ["integer", value.toString()];
  if (typeof value === "number") {
    return [
      Number.isInteger(value) ? "integer" : "real",
      Object.is(value, -0) ? "-0" : value.toString(),
    ];
  }
  if (typeof value === "string") return ["text", value];
  if (typeof value === "boolean") return ["boolean", value ? "1" : "0"];
  throw new Error("Cannot canonically serialize an unsupported SQLite value.");
}

export async function fingerprintTable(db, table, columnNames) {
  if (!columnNames.length) {
    throw new Error(`Cannot fingerprint ${table}: no columns were recorded.`);
  }
  const quotedColumns = columnNames.map(quoteIdentifier).join(", ");
  const quotedTable = quoteIdentifier(table);
  const hash = createHash("sha256");
  hash.update(JSON.stringify(columnNames));
  let count = 0n;
  let lastId = null;
  while (true) {
    const result = lastId === null
      ? await db.execute(
          `SELECT ${quotedColumns} FROM ${quotedTable} ORDER BY id LIMIT 500`
        )
      : await db.execute({
          sql: `SELECT ${quotedColumns} FROM ${quotedTable} WHERE id > ? ORDER BY id LIMIT 500`,
          args: [lastId],
        });
    if (!result.rows.length) break;
    for (const row of result.rows) {
      const canonical = JSON.stringify(
        columnNames.map((column) => canonicalValue(row[column]))
      );
      hash.update(`${Buffer.byteLength(canonical, "utf8")}:${canonical}\n`);
    }
    count += BigInt(result.rows.length);
    lastId = result.rows[result.rows.length - 1].id;
  }
  return { count: count.toString(), sha256: hash.digest("hex") };
}

async function inReadTransaction(db, callback) {
  const tx = await db.transaction("read");
  try {
    const value = await callback(tx);
    await tx.commit();
    return value;
  } catch (error) {
    try {
      await tx.rollback();
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Read-only verification failed and its transaction rollback also failed."
      );
    }
    throw error;
  }
}

async function captureBaselineSchema(db) {
  const { presentTables } = await inspectBaselineSchema(db);
  const columns = {};
  const schema = {};
  const indexes = {};
  const foreignKeys = {};
  const checks = {};
  for (const table of ["orders", "order_items"]) {
    columns[table] = (await getColumns(db, table)).map((column) =>
      String(column.name)
    );
  }
  for (const table of presentTables) {
    schema[table] = (await getColumns(db, table)).map((column) => ({
      name: String(column.name),
      type: String(column.type ?? "").toUpperCase(),
      notnull: Number(column.notnull),
      pk: Number(column.pk ?? 0),
      default: normalizeDefault(column.dflt_value),
    }));
    indexes[table] = [];
    for (const index of await getIndexes(db, table)) {
      indexes[table].push({
        name: String(index.name),
        unique: Number(index.unique),
        partial: Number(index.partial ?? 0),
        columns: await indexColumns(db, String(index.name)),
        keyParts: await indexKeyParts(db, String(index.name)),
      });
    }
    indexes[table].sort((left, right) => left.name.localeCompare(right.name));
    foreignKeys[table] = await getForeignKeys(db, table);
    const object = (await getTables(db)).get(table);
    checks[table] = extractCheckExpressions(object?.sql);
  }
  const schemaFingerprint = createHash("sha256")
    .update(JSON.stringify({ schema, indexes, foreignKeys, checks }))
    .digest("hex");
  return {
    format: 2,
    columns,
    schema,
    indexes,
    foreignKeys,
    checks,
    schemaFingerprint,
  };
}

export async function captureBaseline(db) {
  return inReadTransaction(db, (tx) => captureBaselineSchema(tx));
}

export async function verifyBaselineSchema(db, metadata) {
  const errors = [];
  const tables = await getTables(db);
  for (const [table, expectedColumns] of Object.entries(metadata?.schema ?? {})) {
    if (!tables.has(table)) {
      errors.push(`${table}: baseline table is missing`);
      continue;
    }
    const actualColumns = await getColumns(db, table);
    const byName = new Map(
      actualColumns.map((column) => [String(column.name), column])
    );
    for (const expected of expectedColumns) {
      const actual = byName.get(expected.name);
      if (
        !actual ||
        String(actual.type ?? "").toUpperCase() !== expected.type ||
        Number(actual.notnull) !== expected.notnull ||
        Number(actual.pk ?? 0) !== expected.pk ||
        normalizeDefault(actual.dflt_value) !== expected.default
      ) {
        errors.push(`${table}.${expected.name}: baseline column definition changed`);
      }
    }
    for (const expected of metadata.indexes?.[table] ?? []) {
      const actualIndexes = await getIndexes(db, table);
      const actual = actualIndexes.find(
        (index) => String(index.name) === expected.name
      );
      const actualKeyParts = actual
        ? await indexKeyParts(db, expected.name)
        : [];
      if (
        !actual ||
        Number(actual.unique) !== expected.unique ||
        Number(actual.partial ?? 0) !== expected.partial ||
        (await indexColumns(db, expected.name)).join(",") !==
          expected.columns.join(",") ||
        JSON.stringify(actualKeyParts) !== JSON.stringify(expected.keyParts)
      ) {
        errors.push(`${table}.${expected.name}: baseline index definition changed`);
      }
    }
    const expectedKeys = metadata.foreignKeys?.[table] ?? [];
    const actualKeys = await getForeignKeys(db, table);
    for (const expected of expectedKeys) {
      if (
        !actualKeys.some(
          (actual) =>
            actual.from === expected.from &&
            actual.table === expected.table &&
            actual.to === expected.to &&
            actual.onUpdate === expected.onUpdate &&
            actual.onDelete === expected.onDelete
        )
      ) {
        errors.push(`${table}.${expected.from}: baseline foreign key changed`);
      }
    }
    const actualChecks = extractCheckExpressions(tables.get(table)?.sql);
    const expectedChecks = metadata.checks?.[table] ?? [];
    if (expectedChecks.some((check) => !actualChecks.includes(check))) {
      errors.push(`${table}: baseline CHECK constraint changed`);
    }
  }
  if (errors.length) {
    throw new Error(
      `Baseline schema verification failed:\n- ${errors.join("\n- ")}`
    );
  }
}

async function fingerprintBaselineData(db, metadata) {
  const differences = [];
  const actual = {};
  for (const table of ["orders", "order_items"]) {
    const recordedColumns = metadata?.columns?.[table];
    if (!Array.isArray(recordedColumns) || !recordedColumns.length) {
      differences.push(`${table}: baseline column manifest is missing`);
      continue;
    }
    const currentColumns = await getColumns(db, table);
    const currentNames = new Set(
      currentColumns.map((column) => String(column.name))
    );
    const missing = recordedColumns.filter(
      (column) => !currentNames.has(column)
    );
    if (missing.length) {
      differences.push(
        `${table}: baseline columns missing: ${missing.join(", ")}`
      );
      continue;
    }
    actual[table] = await fingerprintTable(db, table, recordedColumns);
  }
  return { ok: differences.length === 0, differences, actual };
}

export async function verifyPreservationEvidence(migrationStatus) {
  const evidence = migrationStatus.metadata?.preservation;
  if (!evidence || evidence.algorithm !== "canonical-sha256-v1") {
    throw new Error(
      `${migrationStatus.name}: migration-time data-preservation evidence is missing or unsupported.`
    );
  }
  const preservedTables =
    migrationStatus.version === productSortOrder.version
      ? ["orders", "order_items", "products"]
      : ["orders", "order_items"];
  for (const table of preservedTables) {
    const before = evidence.before?.[table];
    const after = evidence.after?.[table];
    if (
      !before ||
      !after ||
      !/^\d+$/.test(String(before.count)) ||
      !/^\d+$/.test(String(after.count)) ||
      !/^[a-f0-9]{64}$/.test(String(before.sha256)) ||
      !/^[a-f0-9]{64}$/.test(String(after.sha256)) ||
      before.count !== after.count ||
      before.sha256 !== after.sha256
    ) {
      throw new Error(
        `${migrationStatus.name}: migration-time preservation evidence is inconsistent for ${table}.`
      );
    }
  }
  return evidence;
}

export async function currentDataFingerprints(db, metadata) {
  return inReadTransaction(db, async (tx) => {
    const result = await fingerprintBaselineData(tx, metadata);
    if (!result.ok) {
      throw new Error(
        `Could not fingerprint current order data:\n- ${result.differences.join("\n- ")}`
      );
    }
    return result.actual;
  });
}

async function getLedger(db) {
  const tables = await getTables(db);
  if (!tables.has("schema_migrations")) return null;
  const columns = await getColumns(db, "schema_migrations");
  const columnNames = new Set(columns.map((column) => String(column.name)));
  const legacyColumns = ["version", "name", "applied_at"];
  const requiredRunnerColumns = ["checksum", "metadata_json"];
  if (
    legacyColumns.every((column) => columnNames.has(column)) &&
    requiredRunnerColumns.some((column) => !columnNames.has(column))
  ) {
    throw new Error(
      "Legacy schema_migrations ledger detected (version, name, applied_at). The runner will not alter it or invent checksums; preserve its history and follow the reviewed adoption procedure in README."
    );
  }
  const expected = {
    version: ["INTEGER", 0, 1],
    name: ["TEXT", 1],
    checksum: ["TEXT", 1],
    applied_at: ["TEXT", 1],
    metadata_json: ["TEXT", 1, 0, "'{}'"],
  };
  const errors = checkColumnShape("schema_migrations", columns, expected);
  if (errors.length) {
    throw new Error(
      `Migration ledger is incompatible:\n- ${errors.join("\n- ")}`
    );
  }
  const nameHasUniqueIndex = await Promise.all(
    (await getIndexes(db, "schema_migrations")).map(async (index) => {
      return (
        Number(index.unique) === 1 &&
        Number(index.partial ?? 0) === 0 &&
        (await indexColumns(db, String(index.name))).join(",") === "name"
      );
    })
  );
  if (!nameHasUniqueIndex.some(Boolean)) {
    throw new Error(
      "Migration ledger is incompatible: name must have a non-partial unique index."
    );
  }
  const rows = await db.execute(
    "SELECT version, name, checksum, applied_at, metadata_json FROM schema_migrations ORDER BY version"
  );
  const versions = new Set();
  const names = new Set();
  for (const row of rows.rows) {
    const version = Number(row.version);
    const name = String(row.name);
    if (!Number.isSafeInteger(version)) {
      throw new Error(`Migration ledger contains an invalid version: ${String(row.version)}.`);
    }
    if (versions.has(version)) {
      throw new Error(`Migration ledger contains duplicate version ${version}.`);
    }
    if (names.has(name)) {
      throw new Error(`Migration ledger contains duplicate migration identity ${name}.`);
    }
    versions.add(version);
    names.add(name);
  }
  return rows.rows;
}

function normalizeMigrationContents(contents) {
  return contents.toString("utf8").replace(/\r\n/g, "\n");
}

function hashMigrationContents(contents) {
  return createHash("sha256").update(contents, "utf8").digest("hex");
}

export function migrationChecksumFromContents(contents) {
  return hashMigrationContents(normalizeMigrationContents(contents));
}

function legacyWindowsMigrationChecksumFromContents(contents) {
  const normalized = normalizeMigrationContents(contents);
  return hashMigrationContents(normalized.replace(/\n/g, "\r\n"));
}

async function migrationChecksumDetails(migration) {
  const path = resolve(SCRIPT_DIR, "migrations", `${migration.name}.mjs`);
  const contents = await readFile(path);
  return {
    checksum: migrationChecksumFromContents(contents),
    legacyWindowsChecksum: legacyWindowsMigrationChecksumFromContents(contents),
  };
}

async function migrationChecksum(migration) {
  return (await migrationChecksumDetails(migration)).checksum;
}

export async function getMigrationStatus(db) {
  assertMigrationDirectoryIsCurrent();
  const rows = await getLedger(db);
  const byVersion = new Map(
    (rows ?? []).map((row) => [Number(row.version), row])
  );
  const migrations = [];
  for (const migration of MIGRATIONS) {
    const { checksum, legacyWindowsChecksum } =
      await migrationChecksumDetails(migration);
    const row = byVersion.get(migration.version);
    const recordedChecksum = row ? String(row.checksum) : null;
    migrations.push({
      version: migration.version,
      name: migration.name,
      checksum,
      applied: Boolean(row),
      appliedAt: row ? String(row.applied_at) : null,
      nameMatches: row ? String(row.name) === migration.name : null,
      checksumMatches: row
        ? recordedChecksum === checksum ||
          recordedChecksum === legacyWindowsChecksum ||
          (migration.version === BASELINE_VERSION &&
            COMPATIBLE_BASELINE_CHECKSUMS.has(recordedChecksum))
        : null,
      metadata: row?.metadata_json
        ? JSON.parse(String(row.metadata_json))
        : null,
    });
  }
  const knownVersions = new Set(MIGRATIONS.map((migration) => migration.version));
  const unknown = (rows ?? []).filter(
    (row) => !knownVersions.has(Number(row.version))
  );
  if (unknown.length) {
    throw new Error(
      `Migration ledger contains unknown version(s): ${unknown.map((row) => String(row.version)).join(", ")}.`
    );
  }
  return migrations;
}

function assertChecksums(status) {
  const changed = status.filter(
    (migration) => migration.applied && !migration.checksumMatches
  );
  if (changed.length) {
    throw new Error(
      `Applied migration file checksum changed: ${changed.map((item) => item.name).join(", ")}. Refusing to continue.`
    );
  }
}

function assertMigrationLedger(status) {
  const nameMismatches = status.filter(
    (migration) => migration.applied && !migration.nameMatches
  );
  if (nameMismatches.length) {
    throw new Error(
      `Migration ledger identity mismatch: ${nameMismatches.map((item) => `version ${item.version} expected ${item.name}`).join(", ")}. Refusing to continue.`
    );
  }
  assertChecksums(status);
}

async function applyPreservingMigration(
  db,
  migration,
  checksum,
  baselineMetadata,
  buildStatements,
  options,
  additionalPreservation = null
) {
  if (additionalPreservation) {
    return applyPreservingMigrationTransaction(
      db,
      migration,
      checksum,
      baselineMetadata,
      buildStatements,
      options,
      additionalPreservation
    );
  }
  await inspectBaselineSchema(db);
  await verifyBaselineSchema(db, baselineMetadata);
  const before = await fingerprintBaselineData(db, baselineMetadata);
  if (!before.ok) {
    throw new Error(
      `Could not establish pre-migration data fingerprints:\n- ${before.differences.join("\n- ")}`
    );
  }

  const statements = await buildStatements(db);
  const migrationStatementCount = statements.length;
  // These migrations only add schema or shipment rows; the post-batch check
  // verifies the precomputed unchanged-data evidence before returning success.
  const metadata = {
    preservation: {
      algorithm: "canonical-sha256-v1",
      before: before.actual,
      after: before.actual,
    },
  };
  statements.push({
    sql: `
      INSERT INTO schema_migrations (version, name, checksum, metadata_json)
      VALUES (?, ?, ?, ?)
    `,
    args: [
      migration.version,
      migration.name,
      checksum,
      JSON.stringify(metadata),
    ],
  });
  if (
    Number.isInteger(options.faultAfterStatement) &&
    options.faultAfterStatement > 0 &&
    options.faultAfterStatement <= migrationStatementCount &&
    (options.faultMigrationVersion == null ||
      options.faultMigrationVersion === migration.version)
  ) {
    statements.splice(
      options.faultAfterStatement,
      0,
      "SELECT json('injected migration failure')"
    );
  }

  await executeMigrationBatch(db, migration, statements);

  const after = await fingerprintBaselineData(db, baselineMetadata);
  if (!after.ok) {
    throw new Error(
      `Could not establish post-migration data fingerprints:\n- ${after.differences.join("\n- ")}`
    );
  }
  for (const table of ["orders", "order_items"]) {
    if (
      before.actual[table].count !== after.actual[table].count ||
      before.actual[table].sha256 !== after.actual[table].sha256
    ) {
      throw new Error(
        `${migration.name} changed ${table}: row count or SHA-256 differs after the atomic migration batch.`
      );
    }
  }
  return metadata.preservation;
}

async function fingerprintAdditionalTables(db, baselineMetadata, tableColumns) {
  const fingerprints = {};
  for (const [table, excludedColumns] of Object.entries(tableColumns)) {
    const schema = baselineMetadata?.schema?.[table];
    if (!Array.isArray(schema)) {
      throw new Error(
        `${table}: baseline schema manifest is missing for preservation verification.`
      );
    }
    const excluded = new Set(excludedColumns);
    const columns = schema
      .map((column) => column.name)
      .filter((name) => !excluded.has(name));
    if (!columns.includes("id")) {
      throw new Error(
        `${table}: baseline schema manifest has no id column for preservation verification.`
      );
    }
    fingerprints[table] = await fingerprintTable(db, table, columns);
  }
  return fingerprints;
}

async function applyPreservingMigrationTransaction(
  db,
  migration,
  checksum,
  baselineMetadata,
  buildStatements,
  options,
  additionalPreservation
) {
  const tx = await db.transaction("write");
  let phase = "pre-migration validation";
  try {
    await inspectBaselineSchema(tx);
    await verifyBaselineSchema(tx, baselineMetadata);
    const before = await fingerprintBaselineData(tx, baselineMetadata);
    if (!before.ok) {
      throw new Error(
        `Could not establish pre-migration data fingerprints:\n- ${before.differences.join("\n- ")}`
      );
    }
    const additionalBefore = await fingerprintAdditionalTables(
      tx,
      baselineMetadata,
      additionalPreservation.tables
    );
    const statements = await buildStatements(tx);
    for (const [index, statement] of statements.entries()) {
      phase = `statement ${index + 1}`;
      await tx.execute(statement);
      if (
        options.faultAfterStatement === index + 1 &&
        (options.faultMigrationVersion == null ||
          options.faultMigrationVersion === migration.version)
      ) {
        await tx.execute("SELECT json('injected migration failure')");
      }
    }

    phase = "post-migration schema validation";
    await additionalPreservation.verify(tx);
    phase = "post-migration data validation";
    const after = await fingerprintBaselineData(tx, baselineMetadata);
    if (!after.ok) {
      throw new Error(
        `Could not establish post-migration data fingerprints:\n- ${after.differences.join("\n- ")}`
      );
    }
    const additionalAfter = await fingerprintAdditionalTables(
      tx,
      baselineMetadata,
      additionalPreservation.tables
    );
    const beforeFingerprints = {
      ...before.actual,
      ...additionalBefore,
    };
    const afterFingerprints = {
      ...after.actual,
      ...additionalAfter,
    };
    for (const table of Object.keys(beforeFingerprints)) {
      if (
        beforeFingerprints[table].count !== afterFingerprints[table].count ||
        beforeFingerprints[table].sha256 !== afterFingerprints[table].sha256
      ) {
        throw new Error(
          `${migration.name} changed ${table}: row count or SHA-256 differs inside the migration transaction.`
        );
      }
    }

    const metadata = {
      preservation: {
        algorithm: "canonical-sha256-v1",
        before: beforeFingerprints,
        after: afterFingerprints,
      },
    };
    phase = "migration ledger recording";
    await tx.execute({
      sql: `
        INSERT INTO schema_migrations (version, name, checksum, metadata_json)
        VALUES (?, ?, ?, ?)
      `,
      args: [
        migration.version,
        migration.name,
        checksum,
        JSON.stringify(metadata),
      ],
    });
    await tx.commit();
    return metadata.preservation;
  } catch (error) {
    try {
      await tx.rollback();
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `${migration.name} failed during ${phase}, and its transaction rollback also failed.`
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${migration.name}: ${phase} failed; original error: ${message}`,
      { cause: error }
    );
  }
}

async function executeMigrationBatch(db, migration, statements) {
  try {
    await db.batch(statements, "write");
  } catch (error) {
    const statementIndex = Number.isInteger(error?.statementIndex)
      ? error.statementIndex + 1
      : null;
    const originalError =
      error instanceof Error && error.cause instanceof Error
        ? error.cause
        : error;
    const location =
      statementIndex == null
        ? "statement index unavailable"
        : `statement ${statementIndex}`;
    const message =
      originalError instanceof Error
        ? originalError.message
        : "Unexpected database error.";
    throw new Error(
      `${migration.name}: batch ${location} failed; original error: ${message}`,
      { cause: error }
    );
  }
}

async function applyBaseline(db, checksum, existingRows, options) {
  const baselineRow = existingRows?.find(
    (row) => Number(row.version) === BASELINE_VERSION
  );
  if (baselineRow) return;
  if (existingRows?.length) {
    throw new Error(
      "A migration ledger exists without the required 0000_baseline record; refusing to adopt it."
    );
  }
  let metadata;
  try {
    metadata = await captureBaselineSchema(db);
  } catch (error) {
    if (
      existingRows !== null ||
      !isRecognizedLegacyBaselineMismatch(error)
    ) {
      throw error;
    }
    await adoptLegacyBaseline(db, checksum, options);
    return;
  }
  const statements = [];
  if (!existingRows) statements.push(baseline.ledgerSql);
  statements.push({
    sql: `
      INSERT INTO schema_migrations (version, name, checksum, metadata_json)
      VALUES (?, ?, ?, ?)
    `,
    args: [
      baseline.version,
      baseline.name,
      checksum,
      JSON.stringify(metadata),
    ],
  });
  if (
    options.faultAfterStatement === 1 &&
    options.faultMigrationVersion === baseline.version
  ) {
    statements.splice(1, 0, "SELECT json('injected migration failure')");
  }
  await executeMigrationBatch(db, baseline, statements);
}

function baselinePreflightErrors(error) {
  const prefix = "Legacy schema preflight failed:\n- ";
  if (!(error instanceof Error) || !error.message.startsWith(prefix)) {
    return null;
  }
  return error.message
    .slice(prefix.length)
    .split("\n- ")
    .filter(Boolean);
}

function isRecognizedLegacyBaselineMismatch(error) {
  const errors = baselinePreflightErrors(error);
  return (
    errors !== null &&
    errors.length > 0 &&
    errors.every((item) =>
      LEGACY_BASELINE_ADOPTION.missingSchemaErrors.has(item)
    )
  );
}

async function assertRecognizedLegacyCatalog(db) {
  const tables = await getTables(db);
  const allowedTables = new Set([
    ...Object.keys(baseline.expectedTables),
    "sqlite_sequence",
  ]);
  const unexpectedTables = [...tables.keys()].filter(
    (name) => !allowedTables.has(name)
  );
  if (unexpectedTables.length) {
    throw new Error(
      `Legacy baseline adoption refused unexpected table or view(s): ${unexpectedTables.sort().join(", ")}.`
    );
  }

  const allowedIndexes = new Set([
    ...baseline.expectedIndexes.map(([name]) => name),
    ...LEGACY_BASELINE_ADOPTION.additionalIndexes,
  ]);
  for (const tableName of Object.keys(baseline.expectedTables)) {
    if (!tables.has(tableName) || String(tables.get(tableName).type) !== "table") {
      continue;
    }
    const signature = baseline.expectedTables[tableName];
    const allowedColumns = new Set([
      ...Object.keys(signature.columns),
      ...Object.keys(signature.optionalColumns ?? {}),
      ...(LEGACY_BASELINE_ADOPTION.additionalColumns[tableName] ?? []),
    ]);
    const unexpectedColumns = (await getColumns(db, tableName))
      .map((column) => String(column.name))
      .filter((name) => !allowedColumns.has(name));
    if (unexpectedColumns.length) {
      throw new Error(
        `Legacy baseline adoption refused unexpected column(s) in ${tableName}: ${unexpectedColumns.sort().join(", ")}.`
      );
    }

    for (const index of await getIndexes(db, tableName)) {
      const name = String(index.name);
      if (name.startsWith("sqlite_autoindex_")) continue;
      if (!allowedIndexes.has(name)) {
        throw new Error(
          `Legacy baseline adoption refused unexpected index ${name}.`
        );
      }
      if (name === "idx_order_items_order_id") {
        const keyParts = await indexKeyParts(db, name);
        if (
          tableName !== "order_items" ||
          Number(index.unique) !== 0 ||
          Number(index.partial ?? 0) !== 0 ||
          !sameStringArray(await indexColumns(db, name), ["order_id"]) ||
          keyParts.length !== 1 ||
          keyParts[0].name !== "order_id" ||
          keyParts[0].descending !== 0 ||
          keyParts[0].collation !== "BINARY"
        ) {
          throw new Error(
            "Legacy baseline adoption refused an incompatible idx_order_items_order_id."
          );
        }
      }
    }
  }

  const triggers = await db.execute(
    "SELECT name FROM sqlite_master WHERE type = 'trigger'"
  );
  if (triggers.rows.length) {
    throw new Error(
      `Legacy baseline adoption refused unexpected trigger(s): ${triggers.rows.map((row) => String(row.name)).sort().join(", ")}.`
    );
  }
}

async function legacyAdoptionStatements(db) {
  const tables = await getTables(db);
  const indexes = new Set();
  for (const tableName of Object.keys(baseline.expectedTables)) {
    if (!tables.has(tableName) || String(tables.get(tableName).type) !== "table") {
      continue;
    }
    for (const index of await getIndexes(db, tableName)) {
      indexes.add(String(index.name));
    }
  }
  const columns = new Map();
  for (const tableName of ["orders", "order_review_history"]) {
    columns.set(
      tableName,
      new Set(
        (await getColumns(db, tableName)).map((column) => String(column.name))
      )
    );
  }
  return LEGACY_BASELINE_ADOPTION.operations.filter((operation) => {
    if (operation.kind === "column") {
      return !columns.get(operation.table)?.has(operation.name);
    }
    if (operation.kind === "table") {
      return !tables.has(operation.name);
    }
    return !indexes.has(operation.name);
  });
}

async function captureLegacyTableManifest(db) {
  const tables = await getTables(db);
  const manifest = {};
  for (const table of Object.keys(baseline.expectedTables)) {
    if (!tables.has(table) || String(tables.get(table).type) !== "table") {
      continue;
    }
    const columns = await getColumns(db, table);
    const primaryKeys = columns
      .filter((column) => Number(column.pk ?? 0) > 0)
      .sort((left, right) => Number(left.pk) - Number(right.pk));
    if (primaryKeys.length !== 1) {
      throw new Error(
        `Legacy baseline adoption cannot fingerprint ${table}: expected a single-column primary key.`
      );
    }
    manifest[table] = {
      columns: columns.map((column) => String(column.name)),
      primaryKey: String(primaryKeys[0].name),
    };
  }
  return manifest;
}

async function fingerprintLegacyTables(db, manifest) {
  const fingerprints = {};
  for (const [table, schema] of Object.entries(manifest)) {
    const quotedColumns = schema.columns.map(quoteIdentifier).join(", ");
    const quotedTable = quoteIdentifier(table);
    const quotedKey = quoteIdentifier(schema.primaryKey);
    const hash = createHash("sha256");
    hash.update(JSON.stringify(schema.columns));
    let count = 0n;
    let lastKey = null;
    while (true) {
      const result =
        lastKey === null
          ? await db.execute(
              `SELECT ${quotedColumns} FROM ${quotedTable} ORDER BY ${quotedKey} LIMIT 500`
            )
          : await db.execute({
              sql: `SELECT ${quotedColumns} FROM ${quotedTable} WHERE ${quotedKey} > ? ORDER BY ${quotedKey} LIMIT 500`,
              args: [lastKey],
            });
      if (!result.rows.length) break;
      for (const row of result.rows) {
        const canonical = JSON.stringify(
          schema.columns.map((column) => canonicalValue(row[column]))
        );
        hash.update(`${Buffer.byteLength(canonical, "utf8")}:${canonical}\n`);
      }
      count += BigInt(result.rows.length);
      lastKey = result.rows[result.rows.length - 1][schema.primaryKey];
    }
    fingerprints[table] = {
      count: count.toString(),
      sha256: hash.digest("hex"),
    };
  }
  return fingerprints;
}

function assertSameFingerprints(before, after) {
  for (const table of Object.keys(before)) {
    if (
      before[table].count !== after[table].count ||
      before[table].sha256 !== after[table].sha256
    ) {
      throw new Error(
        `Legacy baseline adoption changed existing ${table} rows or values.`
      );
    }
  }
}

async function adoptLegacyBaseline(db, checksum, options) {
  const tx = await db.transaction("write");
  try {
    let preflightPassed = false;
    try {
      await inspectBaselineSchema(tx);
      preflightPassed = true;
    } catch (error) {
      if (!isRecognizedLegacyBaselineMismatch(error)) throw error;
    }
    await assertRecognizedLegacyCatalog(tx);
    if (!preflightPassed) {
      const manifest = await captureLegacyTableManifest(tx);
      const before = await fingerprintLegacyTables(tx, manifest);
      const operations = await legacyAdoptionStatements(tx);
      let statementsApplied = 0;
      for (const operation of operations) {
        await tx.execute(operation.sql);
        statementsApplied += 1;
        if (
          options.faultAfterStatement === statementsApplied &&
          options.faultMigrationVersion === BASELINE_VERSION
        ) {
          await tx.execute("SELECT json('injected migration failure')");
        }
      }
      await inspectBaselineSchema(tx);
      const after = await fingerprintLegacyTables(tx, manifest);
      assertSameFingerprints(before, after);
      const integrity = await tx.execute("PRAGMA foreign_key_check");
      if (integrity.rows.length) {
        throw new Error(
          "Legacy baseline adoption refused because foreign-key integrity check failed."
        );
      }
    }

    const metadata = await captureBaselineSchema(tx);
    await tx.execute(baseline.ledgerSql);
    await tx.execute({
      sql: `
        INSERT INTO schema_migrations (version, name, checksum, metadata_json)
        VALUES (?, ?, ?, ?)
      `,
      args: [
        baseline.version,
        baseline.name,
        checksum,
        JSON.stringify(metadata),
      ],
    });
    await tx.commit();
  } catch (error) {
    try {
      await tx.rollback();
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Legacy baseline adoption failed and its transaction rollback also failed."
      );
    }
    throw error;
  }
}

async function validateExistingTable(db, table) {
  const tables = await getTables(db);
  const existing = tables.get(table.name);
  if (!existing) return false;
  if (String(existing.type) !== "table") {
    throw new Error(`${table.name} exists but is not a table.`);
  }
  const errors = checkColumnShape(
    table.name,
    await getColumns(db, table.name),
    table.columns
  );
  const columns = await getColumns(db, table.name);
  const actualChecks = extractCheckExpressions(existing.sql);
  const expectedChecks = (table.checks ?? []).map(normalizeSql);
  if (
    actualChecks.length !== expectedChecks.length ||
    expectedChecks.some((check) => !actualChecks.includes(check))
  ) {
    errors.push(`${table.name}: CHECK constraints do not match the migration.`);
  }
  if (errors.length) {
    throw new Error(
      `Existing ${table.name} has an incompatible shape:\n- ${errors.join("\n- ")}`
    );
  }
  try {
    await validateUniqueConstraints(
      db,
      table.name,
      table.uniqueConstraints ?? [],
      columns,
      table.partialUniqueConstraints ?? []
    );
  } catch (error) {
    throw new Error(
      `Existing ${table.name} has incompatible UNIQUE constraints: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  const actualKeys = await getForeignKeys(db, table.name);
  const expectedKeys = table.foreignKeys ?? [];
  if (
    actualKeys.length !== expectedKeys.length ||
    expectedKeys.some(
      (expected) => !actualKeys.some((actual) => foreignKeyMatches([actual], expected))
    )
  ) {
    throw new Error(
      `Existing ${table.name} has incompatible foreign-key definitions.`
    );
  }
  return true;
}

async function validateExistingColumn(db, column) {
  const tables = await getTables(db);
  const table = tables.get(column.table);
  if (!table || String(table.type) !== "table") {
    throw new Error(`Cannot validate ${column.table}.${column.name}: table is missing.`);
  }
  const columns = await getColumns(db, column.table);
  const existing = columns.find((item) => String(item.name) === column.name);
  if (!existing) return false;
  const errors = checkColumnShape(
    column.table,
    columns,
    { [column.name]: column.expected }
  );
  if (errors.length) {
    throw new Error(
      `Existing ${column.table}.${column.name} has an incompatible shape:\n- ${errors.join("\n- ")}`
    );
  }
  if (column.checkExpression) {
    const checks = extractCheckExpressions(table.sql);
    if (!checks.includes(normalizeSql(column.checkExpression))) {
      throw new Error(
        `Existing ${column.table}.${column.name} is missing its required CHECK constraint.`
      );
    }
  }
  if (column.foreignKey) {
    const keys = (await getForeignKeys(db, column.table)).filter(
      (key) => key.from === column.name
    );
    if (
      keys.length !== 1 ||
      keys[0].table !== column.foreignKey[0] ||
      keys[0].to !== column.foreignKey[1] ||
      keys[0].onDelete !== column.foreignKey[2] ||
      keys[0].onUpdate !== "NO ACTION"
    ) {
      throw new Error(
        `Existing ${column.table}.${column.name} has an incompatible foreign key.`
      );
    }
  }
  return true;
}

async function validateExistingIndex(db, index) {
  const indexes = await getIndexes(db, index.table);
  const existing = indexes.find((item) => String(item.name) === index.name);
  if (!existing) return false;
  const columns = await indexColumns(db, index.name);
  const keyParts = await indexKeyParts(db, index.name);
  if (
    Number(existing.unique) !== (index.unique ? 1 : 0) ||
    Number(existing.partial ?? 0) !== 0 ||
    columns.join(",") !== index.columns.join(",") ||
    keyParts.length !== index.columns.length ||
    keyParts.some(
      (part, position) =>
        part.name !== index.columns[position] ||
        part.descending !== 0 ||
        part.collation !== "BINARY"
    )
  ) {
    throw new Error(
      `Existing index ${index.name} has an incompatible definition.`
    );
  }
  return true;
}

async function validateExistingPartialIndex(db, index) {
  const indexes = await getIndexes(db, index.table);
  const existing = indexes.find((item) => String(item.name) === index.name);
  if (!existing) return false;
  const columns = await indexColumns(db, index.name);
  const keyParts = await indexKeyParts(db, index.name);
  const definition = await db.execute({
    sql: "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?",
    args: [index.name],
  });
  const sql = String(definition.rows[0]?.sql ?? "");
  const wherePosition = sql.toUpperCase().lastIndexOf(" WHERE ");
  const actualWhere =
    wherePosition < 0 ? "" : normalizeSql(sql.slice(wherePosition + 7));
  if (
    Number(existing.unique) !== 1 ||
    Number(existing.partial ?? 0) !== 1 ||
    columns.join(",") !== index.columns.join(",") ||
    keyParts.length !== index.columns.length ||
    keyParts.some(
      (part, position) =>
        part.name !== index.columns[position] ||
        part.descending !== 0 ||
        part.collation !== "BINARY"
    ) ||
    actualWhere !== normalizeSql(index.where)
  ) {
    throw new Error(
      `Existing index ${index.name} has an incompatible partial definition.`
    );
  }
  return true;
}

async function validateExistingTrigger(db, trigger) {
  const result = await db.execute({
    sql: "SELECT tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND name = ?",
    args: [trigger.name],
  });
  const existing = result.rows[0];
  if (!existing) return false;
  const actualSql = normalizeSql(existing.sql).replace(/;+$/, "");
  const expectedSql = normalizeSql(trigger.sql).replace(/;+$/, "");
  if (
    String(existing.tbl_name) !== trigger.table ||
    actualSql !== expectedSql
  ) {
    throw new Error(
      `Existing trigger ${trigger.name} has an incompatible definition.`
    );
  }
  return true;
}

async function foundationStatements(db) {
  const statements = [];
  for (const table of foundation.tables) {
    if (!(await validateExistingTable(db, table))) {
      statements.push(table.sql);
    }
  }
  for (const column of foundation.columns) {
    if (!(await validateExistingColumn(db, column))) {
      statements.push(column.sql);
    }
  }
  for (const index of foundation.indexes) {
    if (!(await validateExistingIndex(db, index))) {
      statements.push(
        `CREATE ${index.unique ? "UNIQUE " : ""}INDEX ${index.name} ON ${index.table} (${index.columns.join(", ")})`
      );
    }
  }
  return statements;
}

async function validateExistingArchivedAt(db) {
  const tables = await getTables(db);
  const orders = tables.get("orders");
  if (!orders) {
    throw new Error("Cannot add orders.archived_at: orders table is missing.");
  }
  if (String(orders.type) !== "table") {
    throw new Error("Cannot add orders.archived_at: orders is not a table.");
  }
  const columns = await getColumns(db, "orders");
  const existing = columns.find((column) => String(column.name) === "archived_at");
  if (!existing) return false;
  if (String(existing.type ?? "").toUpperCase() !== "TEXT") {
    throw new Error(
      `Existing orders.archived_at has an incompatible type: expected TEXT, found ${String(existing.type ?? "(none)")}.`
    );
  }
  if (
    Number(existing.notnull) !== 0 ||
    existing.dflt_value != null ||
    Number(existing.pk ?? 0) !== 0
  ) {
    throw new Error(
      "Existing orders.archived_at is incompatible: expected nullable TEXT with no default and no primary-key role."
    );
  }
  return true;
}

async function archivalStatements(db) {
  const statements = [];
  if (!(await validateExistingArchivedAt(db))) {
    statements.push(archival.column.sql);
  }
  if (!(await validateExistingIndex(db, archival.index))) {
    statements.push(
      `CREATE INDEX ${archival.index.name} ON ${archival.index.table} (${archival.index.columns.join(", ")})`
    );
  }
  return statements;
}

export async function verifyFoundation(db) {
  const errors = [];
  for (const table of foundation.tables) {
    try {
      if (!(await validateExistingTable(db, table))) {
        errors.push(`table ${table.name}: missing`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const column of foundation.columns) {
    try {
      if (!(await validateExistingColumn(db, column))) {
        errors.push(`column ${column.table}.${column.name}: missing`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const index of foundation.indexes) {
    try {
      if (!(await validateExistingIndex(db, index))) {
        errors.push(`index ${index.name}: missing`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (errors.length) {
    throw new Error(`Central-order schema verification failed:\n- ${errors.join("\n- ")}`);
  }
}

export async function verifyOrderArchival(db) {
  const errors = [];
  try {
    if (!(await validateExistingArchivedAt(db))) {
      errors.push("column orders.archived_at: missing");
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  try {
    if (!(await validateExistingIndex(db, archival.index))) {
      errors.push(`index ${archival.index.name}: missing`);
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  if (errors.length) {
    throw new Error(`Order-archival schema verification failed:\n- ${errors.join("\n- ")}`);
  }
}

async function navexShipmentTrackingStatements(db) {
  const statements = [];
  for (const table of navexShipmentTracking.tables) {
    if (!(await validateExistingTable(db, table))) {
      statements.push(table.sql);
    }
  }
  for (const index of navexShipmentTracking.indexes) {
    const exists = index.where
      ? await validateExistingPartialIndex(db, index)
      : await validateExistingIndex(db, index);
    if (!exists) statements.push(index.sql);
  }
  for (const trigger of navexShipmentTracking.triggers) {
    if (!(await validateExistingTrigger(db, trigger))) {
      statements.push(trigger.sql);
    }
  }
  const tables = await getTables(db);
  if (tables.has("navex_parcels")) {
    const sourceCount =
      await navexShipmentTracking.getLegacySourceCount(db);
    statements.push({ sql: navexShipmentTracking.backfillLegacySql });
    statements.push({
      sql: `
        SELECT CASE
          WHEN (SELECT COUNT(*) FROM navex_parcels) = ?
            AND (SELECT COUNT(DISTINCT code) FROM navex_parcels) = ?
            AND (
              SELECT COUNT(shipment.code)
              FROM navex_parcels AS legacy
              LEFT JOIN navex_shipments AS shipment
                ON shipment.code = legacy.code
            ) = ?
          THEN 1
          ELSE json('invalid Navex shipment backfill coverage')
        END
      `,
      args: [sourceCount, sourceCount, sourceCount],
    });
  }
  return statements;
}

export async function verifyNavexShipmentTracking(db) {
  const errors = [];
  for (const table of navexShipmentTracking.tables) {
    try {
      if (!(await validateExistingTable(db, table))) {
        errors.push(`table ${table.name}: missing`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const index of navexShipmentTracking.indexes) {
    try {
      const exists = index.where
        ? await validateExistingPartialIndex(db, index)
        : await validateExistingIndex(db, index);
      if (!exists) errors.push(`index ${index.name}: missing`);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const trigger of navexShipmentTracking.triggers) {
    try {
      if (!(await validateExistingTrigger(db, trigger))) {
        errors.push(`trigger ${trigger.name}: missing`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (errors.length) {
    throw new Error(
      `Navex shipment schema verification failed:\n- ${errors.join("\n- ")}`
    );
  }
}

async function navexManifestSyncStatements(db) {
  const statements = [];
  for (const table of navexManifestSync.tables) {
    if (!(await validateExistingTable(db, table))) {
      statements.push(table.sql);
    }
  }
  for (const index of navexManifestSync.indexes) {
    if (!(await validateExistingIndex(db, index))) {
      statements.push(index.sql);
    }
  }
  return statements;
}

async function productSortOrderStatements(db) {
  const statements = [];
  if (!(await validateExistingColumn(db, productSortOrder.column))) {
    statements.push(productSortOrder.column.sql);
    statements.push(productSortOrder.assignUnsetSortOrderSql);
  }
  return statements;
}

export async function verifyProductSortOrder(db) {
  const errors = [];
  try {
    if (!(await validateExistingColumn(db, productSortOrder.column))) {
      errors.push("column products.sort_order: missing");
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  if (errors.length) {
    throw new Error(
      `Product sort-order schema verification failed:\n- ${errors.join("\n- ")}`
    );
  }
}

async function productPromotionStatements(db) {
  if (await validateExistingColumn(db, productPromotions.column)) return [];
  return [productPromotions.column.sql];
}

export async function verifyProductPromotions(db) {
  if (!(await validateExistingColumn(db, productPromotions.column))) {
    throw new Error("Product promotion schema verification failed: products.is_promo is missing.");
  }
  const invalid = await db.execute(
    "SELECT 1 AS present FROM products WHERE is_promo NOT IN (0, 1) LIMIT 1"
  );
  if (invalid.rows.length) {
    throw new Error("Product promotion schema verification failed: products.is_promo must contain only 0 or 1.");
  }
}

export async function verifyNavexManifestSync(db) {
  const errors = [];
  for (const table of navexManifestSync.tables) {
    try {
      if (!(await validateExistingTable(db, table))) {
        errors.push(`table ${table.name}: missing`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const index of navexManifestSync.indexes) {
    try {
      if (!(await validateExistingIndex(db, index))) {
        errors.push(`index ${index.name}: missing`);
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (errors.length) {
    throw new Error(
      `Navex manifest-sync schema verification failed:\n- ${errors.join("\n- ")}`
    );
  }
}

export async function applyPendingMigrations(db, options = {}) {
  assertMigrationDirectoryIsCurrent();
  const initialRows = await getLedger(db);
  const status = await getMigrationStatus(db);
  assertMigrationLedger(status);
  for (const migration of status) {
    if (migration.applied && migration.version > BASELINE_VERSION) {
      await verifyPreservationEvidence(migration);
    }
  }
  const recordedVersions = new Set(
    (initialRows ?? []).map((row) => Number(row.version))
  );
  for (let index = 1; index < MIGRATIONS.length; index += 1) {
    if (
      recordedVersions.has(MIGRATIONS[index].version) &&
      !recordedVersions.has(MIGRATIONS[index - 1].version)
    ) {
      throw new Error(
        `Migration version ${MIGRATIONS[index].version} exists without ${MIGRATIONS[index - 1].name}.`
      );
    }
  }

  const baselineChecksum = await migrationChecksum(baseline);
  await applyBaseline(db, baselineChecksum, initialRows, options);
  const afterBaseline = await getMigrationStatus(db);
  assertMigrationLedger(afterBaseline);
  const baselineMetadata = afterBaseline.find(
    (item) => item.version === BASELINE_VERSION
  )?.metadata;
  if (
    !baselineMetadata ||
    baselineMetadata.format !== 2 ||
    !baselineMetadata.columns
  ) {
    throw new Error("The baseline record has no supported schema manifest.");
  }

  const migration = foundation;
  const migrationStatus = afterBaseline.find(
    (item) => item.version === migration.version
  );
  if (!migrationStatus?.applied) {
    const checksum = await migrationChecksum(migration);
    await applyPreservingMigration(
      db,
      migration,
      checksum,
      baselineMetadata,
      foundationStatements,
      options
    );
  }
  await verifyFoundation(db);

  const afterFoundation = await getMigrationStatus(db);
  assertMigrationLedger(afterFoundation);
  const archivalMigrationStatus = afterFoundation.find(
    (item) => item.version === archival.version
  );
  if (!archivalMigrationStatus?.applied) {
    const checksum = await migrationChecksum(archival);
    await applyPreservingMigration(
      db,
      archival,
      checksum,
      baselineMetadata,
      archivalStatements,
      options
    );
  }
  await verifyOrderArchival(db);
  const afterArchival = await getMigrationStatus(db);
  assertMigrationLedger(afterArchival);
  const shipmentTrackingStatus = afterArchival.find(
    (item) => item.version === navexShipmentTracking.version
  );
  if (!shipmentTrackingStatus?.applied) {
    const checksum = await migrationChecksum(navexShipmentTracking);
    await applyPreservingMigration(
      db,
      navexShipmentTracking,
      checksum,
      baselineMetadata,
      navexShipmentTrackingStatements,
      options
    );
  }
  await verifyNavexShipmentTracking(db);
  const afterShipmentTracking = await getMigrationStatus(db);
  assertMigrationLedger(afterShipmentTracking);
  const manifestSyncStatus = afterShipmentTracking.find(
    (item) => item.version === navexManifestSync.version
  );
  if (!manifestSyncStatus?.applied) {
    const checksum = await migrationChecksum(navexManifestSync);
    await applyPreservingMigration(
      db,
      navexManifestSync,
      checksum,
      baselineMetadata,
      navexManifestSyncStatements,
      options
    );
  }
  await verifyNavexManifestSync(db);
  const afterManifestSync = await getMigrationStatus(db);
  assertMigrationLedger(afterManifestSync);
  const productSortOrderStatus = afterManifestSync.find(
    (item) => item.version === productSortOrder.version
  );
  if (!productSortOrderStatus?.applied) {
    const checksum = await migrationChecksum(productSortOrder);
    await applyPreservingMigration(
      db,
      productSortOrder,
      checksum,
      baselineMetadata,
      productSortOrderStatements,
      options,
      {
        tables: { products: ["sort_order"] },
        verify: verifyProductSortOrder,
      }
    );
  }
  await verifyProductSortOrder(db);
  const afterProductSortOrder = await getMigrationStatus(db);
  assertMigrationLedger(afterProductSortOrder);
  const productPromotionsStatus = afterProductSortOrder.find(
    (item) => item.version === productPromotions.version
  );
  if (!productPromotionsStatus?.applied) {
    const checksum = await migrationChecksum(productPromotions);
    await applyPreservingMigration(
      db,
      productPromotions,
      checksum,
      baselineMetadata,
      productPromotionStatements,
      options,
      {
        tables: { products: ["is_promo"] },
        verify: verifyProductPromotions,
      }
    );
  }
  await verifyProductPromotions(db);
  const finalStatus = await getMigrationStatus(db);
  assertMigrationLedger(finalStatus);
  for (const migrationStatus of finalStatus) {
    if (migrationStatus.applied && migrationStatus.version > BASELINE_VERSION) {
      await verifyPreservationEvidence(migrationStatus);
    }
  }
  return finalStatus;
}

export async function verifyDatabase(db) {
  assertMigrationDirectoryIsCurrent();
  const tables = await getTables(db);
  if (!tables.has("schema_migrations")) {
    throw new Error("No migration ledger exists; baseline has not been applied.");
  }
  const status = await getMigrationStatus(db);
  assertMigrationLedger(status);
  const pending = status.filter((migration) => !migration.applied);
  if (pending.length) {
    throw new Error(
      `Migration verification failed; pending migration(s): ${pending.map((migration) => migration.name).join(", ")}.`
    );
  }
  const baselineStatus = status.find(
    (item) => item.version === BASELINE_VERSION
  );
  if (
    !baselineStatus?.applied ||
    !baselineStatus.metadata ||
    baselineStatus.metadata.format !== 2
  ) {
    throw new Error("The required 0000_baseline record is missing.");
  }
  await inspectBaselineSchema(db);
  await verifyBaselineSchema(db, baselineStatus.metadata);
  const data = await currentDataFingerprints(db, baselineStatus.metadata);
  const foundationStatus = status.find((item) => item.version === foundation.version);
  if (foundationStatus?.applied) {
    await verifyPreservationEvidence(foundationStatus);
    await verifyFoundation(db);
  }
  const archivalStatus = status.find((item) => item.version === archival.version);
  if (archivalStatus?.applied) {
    await verifyPreservationEvidence(archivalStatus);
    await verifyOrderArchival(db);
  }
  const shipmentTrackingStatus = status.find(
    (item) => item.version === navexShipmentTracking.version
  );
  if (shipmentTrackingStatus?.applied) {
    await verifyPreservationEvidence(shipmentTrackingStatus);
    await verifyNavexShipmentTracking(db);
  }
  const manifestSyncStatus = status.find(
    (item) => item.version === navexManifestSync.version
  );
  if (manifestSyncStatus?.applied) {
    await verifyPreservationEvidence(manifestSyncStatus);
    await verifyNavexManifestSync(db);
  }
  const productSortOrderStatus = status.find(
    (item) => item.version === productSortOrder.version
  );
  if (productSortOrderStatus?.applied) {
    await verifyPreservationEvidence(productSortOrderStatus);
    await verifyProductSortOrder(db);
  }
  const productPromotionsStatus = status.find(
    (item) => item.version === productPromotions.version
  );
  if (productPromotionsStatus?.applied) {
    await verifyPreservationEvidence(productPromotionsStatus);
    await verifyProductPromotions(db);
  }
  return { status, data };
}

export async function checkDatabaseReadOnly(db) {
  assertMigrationDirectoryIsCurrent();
  return inReadTransaction(db, async (tx) => {
    const errors = [];
    try {
      await inspectBaselineSchema(tx);
    } catch (error) {
      if (tx.closed === true) throw error;
      if (!(error instanceof Error)) throw error;
      const details = error.message.split("\n").slice(1);
      errors.push(
        ...details
          .map((detail) => detail.replace(/^\s*-\s*/, "").trim())
          .filter(Boolean)
      );
      if (!errors.length) errors.push(error.message);
    }

    const tables = await getTables(tx);
    const counts = {};
    for (const table of ["orders", "order_items"]) {
      const definition = tables.get(table);
      if (!definition || String(definition.type) !== "table") {
        counts[table] = null;
        continue;
      }
      const result = await tx.execute(
        `SELECT COUNT(*) AS count FROM ${quoteIdentifier(table)}`
      );
      counts[table] = String(result.rows[0]?.count ?? 0);
    }
    const foreignKeysResult = await tx.execute("PRAGMA foreign_keys");
    const foreignKeysValue = foreignKeysResult.rows[0]?.foreign_keys;
    const ledgerDefinition = tables.get("schema_migrations");
    let ledger = null;
    if (ledgerDefinition) {
      const ledgerColumns = await getColumns(tx, "schema_migrations");
      const expectedLedgerColumns = {
        version: ["INTEGER", 0, 1],
        name: ["TEXT", 1],
        checksum: ["TEXT", 1],
        applied_at: ["TEXT", 1],
        metadata_json: ["TEXT", 1, 0, "'{}'"],
      };
      const expectedNames = Object.keys(expectedLedgerColumns);
      const actualNames = ledgerColumns.map((column) => String(column.name));
      const columnErrors = checkColumnShape(
        "schema_migrations",
        ledgerColumns,
        expectedLedgerColumns
      );
      const indexes = await getIndexes(tx, "schema_migrations");
      const hasUniqueNameIndex = await Promise.all(
        indexes.map(async (index) =>
          Number(index.unique) === 1 &&
          Number(index.partial ?? 0) === 0 &&
          (await indexColumns(tx, String(index.name))).join(",") === "name"
        )
      );
      const rowCount = await tx.execute(
        "SELECT COUNT(*) AS count FROM schema_migrations"
      );
      const compatible =
        String(ledgerDefinition.type) === "table" &&
        expectedNames.length === actualNames.length &&
        expectedNames.every((name) => actualNames.includes(name)) &&
        columnErrors.length === 0 &&
        hasUniqueNameIndex.some(Boolean);
      ledger = {
        compatible,
        notice: compatible
          ? null
          : "ancien registre détecté : adoption non implémentée",
        columns: ledgerColumns.map((column) => ({
          name: String(column.name),
          type: String(column.type ?? "(aucun)"),
        })),
        rowCount: String(rowCount.rows[0]?.count ?? 0),
      };
    }
    return {
      ok: errors.length === 0,
      errors,
      counts,
      foreignKeys:
        foreignKeysValue == null ? null : Number(foreignKeysValue),
      ledger,
    };
  });
}

export function migrationPlan() {
  assertMigrationDirectoryIsCurrent();
  return MIGRATIONS.map((migration) => ({
    version: migration.version,
    name: migration.name,
    description: migration.description,
    sql: migration.planSql,
  }));
}

export function inspectMigrationAuthToken(token) {
  const value = typeof token === "string" ? token : "";
  const diagnostics = {
    present: value.length > 0,
    length: value.length,
    hasBearerPrefix: /^Bearer(?:\s|$)/i.test(value),
    hasLeadingOrTrailingWhitespace: value !== value.trim(),
    hasWhitespace: /\s/.test(value),
    hasControlCharacters: /[\u0000-\u001f\u007f]/.test(value),
    asciiOnly: /^[\x00-\x7f]*$/.test(value),
    bearerTokenCharactersOnly: /^[A-Za-z0-9._~+/-]+=*$/.test(value),
  };
  diagnostics.valid =
    diagnostics.present &&
    !diagnostics.hasBearerPrefix &&
    !diagnostics.hasLeadingOrTrailingWhitespace &&
    !diagnostics.hasWhitespace &&
    !diagnostics.hasControlCharacters &&
    diagnostics.asciiOnly &&
    diagnostics.bearerTokenCharactersOnly;
  return diagnostics;
}

export function resolveMigrationTarget(env, args) {
  const urlValue = env.MIGRATION_DATABASE_URL;
  if (!urlValue) {
    throw new Error("MIGRATION_DATABASE_URL must be set explicitly.");
  }
  const remoteFlag = args.includes("--remote");
  const expectIndex = args.indexOf("--expect-host");
  const expectedHost = expectIndex >= 0 ? args[expectIndex + 1] : null;
  if (expectIndex >= 0 && (!expectedHost || expectedHost.startsWith("--"))) {
    throw new Error("--expect-host requires a hostname.");
  }
  const extraFlags = args.filter(
    (arg, index) =>
      arg === "--remote" ||
      (arg === "--expect-host" && index === expectIndex) ||
      index === expectIndex + 1
  );
  const invalidArgs = args.filter((arg) => !extraFlags.includes(arg));
  if (invalidArgs.length) {
    throw new Error(`Unsupported migration option: ${invalidArgs[0]}`);
  }

  let parsed;
  try {
    parsed = new URL(urlValue);
  } catch {
    throw new Error("MIGRATION_DATABASE_URL is not a valid URL.");
  }
  if (parsed.protocol === "file:") {
    if (remoteFlag || expectedHost) {
      throw new Error("--remote and --expect-host are only valid for a remote target.");
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error("MIGRATION_DATABASE_URL has unsupported file URL components.");
    }
    if (parsed.hostname && parsed.hostname !== "localhost") {
      throw new Error("MIGRATION_DATABASE_URL must refer to a local file.");
    }
    return { kind: "local", url: urlValue, host: null };
  }
  if (parsed.protocol !== "https:") {
    if (parsed.protocol === "libsql:") {
      throw new Error(
        `Remote target uses libsql://${parsed.host}; rewrite it as https://${parsed.host} with the same host.`
      );
    }
    throw new Error(
      "Remote migration targets must use HTTPS; HTTP and non-HTTPS URL schemes are refused."
    );
  }
  if (!remoteFlag) {
    throw new Error("Remote database target refused: pass --remote explicitly.");
  }
  if (!expectedHost) {
    throw new Error("Remote database target refused: pass --expect-host <hostname>.");
  }
  const tokenDiagnostics = inspectMigrationAuthToken(env.MIGRATION_AUTH_TOKEN);
  if (!tokenDiagnostics.present) {
    throw new Error("MIGRATION_AUTH_TOKEN must be set explicitly for remote targets.");
  }
  if (!tokenDiagnostics.valid) {
    throw new Error(
      "MIGRATION_AUTH_TOKEN has invalid formatting; run `node scripts/migrate.mjs token-check` for value-free diagnostics."
    );
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.port ||
    !["", "/"].includes(parsed.pathname)
  ) {
    throw new Error("MIGRATION_DATABASE_URL contains unsupported URL components.");
  }
  const host = parsed.hostname.toLowerCase();
  const expected = expectedHost.toLowerCase();
  if (!host || host !== expected) {
    throw new Error("Remote target host does not match --expect-host.");
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    isIP(host)
  ) {
    throw new Error("Remote migration targets cannot use local or IP hosts.");
  }
  return { kind: "remote", url: urlValue, host };
}

export async function confirmRemoteTarget(target, input = process.stdin, output = process.stdout) {
  if (target.kind !== "remote") return;
  output.write(`Remote migration target host: ${target.host}\n`);
  if (!input.isTTY || !output.isTTY) {
    throw new Error("Remote migration refused: an interactive terminal is required.");
  }
  const { createInterface } = await import("node:readline/promises");
  const readline = createInterface({ input, output });
  try {
    const answer = await readline.question(
      `Type the host "${target.host}" to continue: `
    );
    if (answer !== target.host) {
      throw new Error("Remote migration refused: host confirmation did not match.");
    }
  } finally {
    readline.close();
  }
}

export function redactMigrationSecrets(message, env) {
  let redacted = String(message);
  const url = env.MIGRATION_DATABASE_URL;
  if (url) redacted = redacted.split(url).join("[redacted]");
  const token = env.MIGRATION_AUTH_TOKEN;
  if (token) {
    if (/^[A-Za-z0-9._~-]+$/.test(token)) {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      redacted = redacted.replace(
        new RegExp(
          `(^|[^A-Za-z0-9._~-])${escaped}(?=$|[^A-Za-z0-9._~-])`,
          "g"
        ),
        "$1[redacted]"
      );
    } else {
      redacted = redacted.split(token).join("[redacted]");
    }
  }
  return redacted;
}

export function safeMigrationErrorMessage(error, env) {
  const message =
    error instanceof Error ? error.message : "Unexpected migration error.";
  return redactMigrationSecrets(message, env)
    .replace(/\b(?:https?|wss?|file|libsql):\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(
      /\b(?:proxy-)?authorization\b["']?\s*[:=]\s*["']?[^\r\n,}]+/gi,
      "[redacted-header]"
    )
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, "[redacted]");
}

function safeDiagnosticField(value, env) {
  if (typeof value !== "string") return null;
  const redacted = redactMigrationSecrets(value, env);
  if (redacted !== value || !/^[A-Za-z][A-Za-z0-9_.-]{0,39}$/.test(value)) {
    return null;
  }
  return value;
}

function safeDiagnosticMessage(error, env) {
  const message = safeMigrationErrorMessage(error, env);
  const maxLength = 160;
  const bounded =
    message.length > maxLength
      ? `${message.slice(0, maxLength - 3)}...`
      : message;
  return JSON.stringify(bounded);
}

function migrationErrorType(name, code) {
  if (/^(?:ENOTFOUND|EAI_AGAIN|EAI_FAIL|EAI_NONAME)$/.test(code ?? "")) {
    return "dns";
  }
  if (/^(?:CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_|UNABLE_TO_VERIFY)/.test(code ?? "")) {
    return "tls";
  }
  if (/^(?:ECONN|EHOST|ENET|EPIPE|ETIMEDOUT|UND_ERR_(?:CONNECT|SOCKET))/.test(code ?? "")) {
    return "socket";
  }
  if (name === "TypeError") return "fetch";
  if (
    name === "ResponseError" ||
    name === "HttpServerError" ||
    code === "SERVER_ERROR"
  ) {
    return "http";
  }
  if (
    name === "LibsqlError" ||
    code?.startsWith("HRANA_") ||
    code?.startsWith("SQLITE_")
  ) {
    return "database";
  }
  return "other";
}

export function formatSafeErrorCauseChain(error, env) {
  if (
    error === null ||
    typeof error !== "object" ||
    !("cause" in error) ||
    error.cause == null
  ) {
    return [];
  }

  const lines = [];
  const seen = new Set();
  let current = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || typeof current !== "object" || seen.has(current)) {
      break;
    }
    seen.add(current);

    const name = safeDiagnosticField(current.name, env) ?? "Error";
    const message = safeDiagnosticMessage(current, env);
    const code = safeDiagnosticField(current.code, env);
    const syscall = safeDiagnosticField(current.syscall, env);
    const type = migrationErrorType(name, code);
    const fields = [`name=${name}`, `message=${message}`];
    if (code) fields.push(`code=${code}`);
    if (syscall) fields.push(`syscall=${syscall}`);
    fields.push(`type=${type}`);
    lines.push(`cause[${depth}]: ${fields.join(" ")}`);

    current = current.cause;
  }
  return lines;
}

export { migrationChecksum };
