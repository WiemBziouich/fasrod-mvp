export const version = 4;
export const name = "0004_navex_manifest_sync";
export const description = "Track Navex manifest discovery attempts";
export const baseline = false;

export const tables = [
  {
    name: "navex_manifest_sync",
    sql: `
      CREATE TABLE navex_manifest_sync (
        manifest_id INTEGER PRIMARY KEY CHECK (manifest_id > 0),
        manifest_date TEXT,
        processing_status TEXT NOT NULL
          CHECK (processing_status IN ('processing', 'succeeded', 'partial', 'failed')),
        last_attempt_at TEXT NOT NULL,
        successful_at TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count > 0),
        error_code TEXT CHECK (
          error_code IS NULL OR error_code IN (
            'navex_auth',
            'navex_bad_response',
            'navex_timeout',
            'navex_network',
            'navex_database',
            'navex_import_failed'
          )
        ),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `,
    columns: {
      manifest_id: ["INTEGER", 0, 1],
      manifest_date: ["TEXT", 0],
      processing_status: ["TEXT", 1],
      last_attempt_at: ["TEXT", 1],
      successful_at: ["TEXT", 0],
      attempt_count: ["INTEGER", 1, 0, "1"],
      error_code: ["TEXT", 0],
      created_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
      updated_at: ["TEXT", 1, 0, "(datetime('now'))", "datetime('now')"],
    },
    checks: [
      "manifest_id > 0",
      "processing_status IN ('processing', 'succeeded', 'partial', 'failed')",
      "attempt_count > 0",
      "error_code IS NULL OR error_code IN ('navex_auth', 'navex_bad_response', 'navex_timeout', 'navex_network', 'navex_database', 'navex_import_failed')",
    ],
    uniqueConstraints: [],
    foreignKeys: [],
  },
];

export const indexes = [
  {
    name: "idx_navex_manifest_sync_status_attempt",
    table: "navex_manifest_sync",
    columns: ["processing_status", "last_attempt_at"],
    unique: false,
    sql: "CREATE INDEX idx_navex_manifest_sync_status_attempt ON navex_manifest_sync (processing_status, last_attempt_at)",
  },
];

export const planSql = [
  tables[0].sql.trim(),
  indexes[0].sql,
  "INSERT INTO schema_migrations (version, name, checksum, metadata_json) VALUES (4, '0004_navex_manifest_sync', '<sha256>', '<preservation evidence>')",
];
