import { createClient } from "@libsql/client";
import {
  applyPendingMigrations,
  checkDatabaseReadOnly,
  confirmRemoteTarget,
  formatSafeErrorCauseChain,
  getMigrationStatus,
  inspectMigrationAuthToken,
  migrationPlan,
  resolveMigrationTarget,
  safeMigrationErrorMessage,
  verifyDatabase,
} from "./migration-runner.mjs";

const [command, ...args] = process.argv.slice(2);
const commands = new Set([
  "status",
  "plan",
  "apply",
  "verify",
  "check",
  "token-check",
]);

function formatStatus(migrations) {
  for (const migration of migrations) {
    const state = migration.applied ? "applied" : "pending";
    const checksumState =
      migration.checksumMatches === false ? " CHECKSUM MISMATCH" : "";
    const nameState =
      migration.nameMatches === false ? " NAME MISMATCH" : "";
    console.info(
      `${String(migration.version).padStart(4, "0")} ${migration.name}: ${state}${nameState}${checksumState}` +
        (migration.appliedAt ? ` at ${migration.appliedAt}` : "")
    );
    if (migration.applied) {
      console.info(`  sha256 ${migration.checksum}`);
    }
  }
}

function printPlan() {
  for (const migration of migrationPlan()) {
    console.info(`\n-- ${String(migration.version).padStart(4, "0")} ${migration.name}: ${migration.description}`);
    for (const statement of migration.sql) console.info(`${statement};`);
  }
}

function singleLine(value) {
  return String(value)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 240);
}

async function main() {
  if (!commands.has(command)) {
    throw new Error(
      "Usage: node scripts/migrate.mjs <status|plan|apply|verify|check|token-check> [--remote --expect-host <hostname>]"
    );
  }
  if (command === "token-check") {
    if (args.length) {
      throw new Error("token-check does not accept additional arguments.");
    }
    const diagnostics = inspectMigrationAuthToken(
      process.env.MIGRATION_AUTH_TOKEN
    );
    console.info("Token format check (secret value never shown):");
    console.info(
      `charactersReceived=${diagnostics.length} containsWhitespace=${diagnostics.hasWhitespace} containsControlCharacters=${diagnostics.hasControlCharacters} ASCIIOnly=${diagnostics.asciiOnly} allowedTokenCharactersOnly=${diagnostics.bearerTokenCharactersOnly} includesBearerPrefix=${diagnostics.hasBearerPrefix} valid=${diagnostics.valid}`
    );
    if (!diagnostics.valid) {
      console.error(
        diagnostics.length === 1 && diagnostics.hasControlCharacters
          ? "Only one control character reached the checker, not a token. No database connection was attempted."
          : "The input is not a valid token format. No database connection was attempted."
      );
      process.exitCode = 1;
    }
    return;
  }
  const target = resolveMigrationTarget(process.env, args);
  await confirmRemoteTarget(target);
  if (target.kind === "remote") {
    console.info(`Confirmed migration target host: ${target.host}`);
  } else {
    console.info("Migration target: local SQLite file.");
  }

  if (command === "plan") {
    printPlan();
    return;
  }

  const db = createClient({
    url: target.url,
    intMode: "bigint",
    ...(target.kind === "remote"
      ? { authToken: process.env.MIGRATION_AUTH_TOKEN }
      : {}),
  });
  try {
    if (command === "status") {
      const ledger = await db.execute(`
        SELECT 1 AS present
        FROM sqlite_master
        WHERE type = 'table' AND name = 'schema_migrations'
      `);
      if (!ledger.rows.length) {
        console.info("Migration ledger: not initialized.");
        return;
      }
      formatStatus(await getMigrationStatus(db));
      return;
    }
    if (command === "check") {
      const result = await checkDatabaseReadOnly(db);
      console.info(`Baseline schema: ${result.ok ? "OK" : "ECARTS"}`);
      const maxErrors = 24;
      for (const error of result.errors.slice(0, maxErrors)) {
        console.info(`- ${singleLine(error)}`);
      }
      if (result.errors.length > maxErrors) {
        console.info(`- ... ${result.errors.length - maxErrors} autres écarts`);
      }
      for (const table of ["orders", "order_items"]) {
        console.info(`${table}: count=${result.counts[table] ?? "unavailable"}`);
      }
      console.info(
        `PRAGMA foreign_keys=${result.foreignKeys == null ? "unavailable" : result.foreignKeys} (unchanged)`
      );
      if (result.ledger?.notice) {
        const columns = result.ledger.columns
          .map(
            (column) =>
              `${singleLine(column.name)} ${singleLine(column.type)}`
          )
          .join(", ");
        console.info(result.ledger.notice);
        console.info(`schema_migrations columns: ${columns}`);
        console.info(`schema_migrations rows: ${result.ledger.rowCount}`);
      }
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (command === "apply") {
      const foreignKeys = await db.execute("PRAGMA foreign_keys");
      console.info(
        `PRAGMA foreign_keys=${Number(foreignKeys.rows[0]?.foreign_keys ?? 0)} (unchanged)`
      );
      formatStatus(await applyPendingMigrations(db));
      return;
    }
    const result = await verifyDatabase(db);
    formatStatus(result.status);
    for (const table of ["orders", "order_items"]) {
      const fingerprint = result.data[table];
      console.info(
        `${table}: count=${fingerprint.count} sha256=${fingerprint.sha256}`
      );
    }
    console.info("Schema and baseline data verification passed.");
  } finally {
    await db.close();
  }
}

main().catch((error) => {
  const message = safeMigrationErrorMessage(error, process.env);
  console.error(`Migration command stopped: ${message}`);
  for (const diagnostic of formatSafeErrorCauseChain(error, process.env)) {
    console.error(`Migration diagnostic: ${diagnostic}`);
  }
  process.exitCode = 1;
});
