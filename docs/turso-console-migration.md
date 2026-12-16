# Migration console Turso — 0001 à 0003

## Avertissement de compatibilité

Ce guide est dérivé des modules `0001_central_order_foundation.mjs`, `0002_order_archival.mjs` et `0003_navex_shipment_tracking.mjs`. Il applique leurs changements de schéma et le backfill Navex, sauf les triggers reportés ci-dessous.

**Ce guide n'est pas équivalent au lanceur et ne préserve pas son ledger.** Il n'insère aucune ligne dans `schema_migrations` : le lanceur calcule les checksums et les métadonnées de préservation des données. Les valeurs `<sha256>` et `<preservation evidence>` des `planSql` ne sont pas exécutables. Le lanceur applique maintenant les instructions de chaque migration et son entrée de ledger dans une unique `client.batch(..., "write")`. Ses empreintes sont calculées avant la batch, recopiées comme invariants attendus dans le ledger, puis revérifiées après la batch. Si cette vérification post-batch échoue, elle signale l'écart, mais ne peut pas annuler une batch déjà validée.

En cas d'erreur de batch, le lanceur rapporte le nom de la migration, l'index de l'instruction en échec et le message de l'erreur d'origine. Il ne doit pas remplacer cette cause par un diagnostic secondaire `TRANSACTION_CLOSED`.

La console SQL ne reproduit ni ces calculs ni le comportement atomique du lanceur. N'utilisez pas ce guide comme répétition équivalente à une exécution du lanceur.

La base inspectée n'a pas de ledger. Ne lancez pas les étapes d'écriture si la conservation de l'historique des migrations est exigée. N'inventez pas de ligne de ledger après coup. Les résultats d'étape ne rendent pas cette migration enregistrée.

Chaque bloc SQL ci-dessous contient une seule instruction, sur une ligne. Exécutez chaque bloc séparément. N'exécutez pas ce guide depuis le terminal. Il ne lit aucun fichier d'environnement et ne se connecte pas à Navex.

## Étape 0 — contrôles avant écriture

Arrêtez si les comptes diffèrent des valeurs observées avant la migration : 278 commandes, 424 articles, 550 colis Navex et 14 produits.

**P0-01 — Comptes de référence**

```sql
SELECT 'orders' AS table_name, COUNT(*) AS row_count FROM orders UNION ALL SELECT 'order_items', COUNT(*) FROM order_items UNION ALL SELECT 'navex_parcels', COUNT(*) FROM navex_parcels UNION ALL SELECT 'products', COUNT(*) FROM products ORDER BY table_name;
```

Attendu : `orders=278`, `order_items=424`, `navex_parcels=550`, `products=14`.

**P0-02 — Schéma existant, sans lignes de données**

```sql
SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger') AND name NOT LIKE 'sqlite_%' ORDER BY type, name;
```

Attendu : les définitions correspondent au schéma existant examiné. Arrêtez si un objet des étapes suivantes existe déjà avec une définition inattendue.

Le baseline exige également sur `order_items` exactement ces contraintes : `CHECK (qty >= 1)`, `CHECK (unit_price >= 0)` et `CHECK (line_total >= 0)`. Les migrations présentes ne reconstruisent pas `order_items`.

**P0-03 — État actuel des clés étrangères**

```sql
PRAGMA foreign_keys;
```

Notez la valeur retournée. Ne la changez pas dans cette procédure; le lanceur laisse ce réglage inchangé. Ce PRAGMA est propre à la connexion; si la console ouvre une connexion par instruction, la valeur finale ne prouve pas à elle seule une modification de la base.

**P0-04 — Tables nouvelles absentes**

```sql
SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('customers', 'customer_phones', 'order_activity', 'navex_shipments', 'navex_shipment_events', 'navex_order_shipment_associations') ORDER BY name;
```

Attendu : aucune ligne.

**P0-05 — Ledger absent**

```sql
SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations';
```

Attendu pour la base inspectée : aucune ligne. Cette absence signifie aussi que cette procédure ne peut pas conserver un historique de migration.

**P0-06 — Colonnes à ajouter absentes**

```sql
SELECT name FROM pragma_table_info('orders') WHERE name IN ('customer_id', 'source', 'archived_at') ORDER BY name;
```

Attendu pour la base inspectée : aucune ligne. Si une colonne existe déjà, ne rejouez pas son `ALTER TABLE`; vérifiez d'abord sa définition et passez à la colonne suivante seulement si elle est compatible.

**P0-07 — Codes Navex non nuls et uniques**

```sql
SELECT COUNT(*) AS rows, COUNT(code) AS non_null_codes, COUNT(DISTINCT code) AS distinct_codes FROM navex_parcels;
```

Attendu : `550`, `550`, `550`. Sinon, arrêtez avant l'étape 3.

**P0-08 — Intégrité référentielle existante**

```sql
PRAGMA foreign_key_check;
```

Attendu : aucune ligne. Si des lignes apparaissent, arrêtez et faites examiner l'état existant avant toute écriture.

## Étape 1 — migration 0001 : fondation des commandes

Exécutez les trois créations de table :

**S1-01 — `customers`**

```sql
CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY AUTOINCREMENT, display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0), created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
```

**S1-02 — `customer_phones`**

```sql
CREATE TABLE IF NOT EXISTS customer_phones (id INTEGER PRIMARY KEY AUTOINCREMENT, customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT, phone TEXT NOT NULL CHECK (length(trim(phone)) > 0), normalized_phone TEXT NOT NULL CHECK (length(trim(normalized_phone)) > 0), label TEXT NOT NULL DEFAULT 'other' CHECK (label IN ('primary', 'secondary', 'other')), is_verified INTEGER NOT NULL DEFAULT 0 CHECK (is_verified IN (0, 1)), created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (customer_id, normalized_phone));
```

**S1-03 — `order_activity`**

```sql
CREATE TABLE IF NOT EXISTS order_activity (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT, event_type TEXT NOT NULL CHECK (length(trim(event_type)) > 0), actor_type TEXT NOT NULL CHECK (actor_type IN ('system', 'staff', 'legacy')), staff_identifier TEXT CHECK (staff_identifier IS NULL OR length(trim(staff_identifier)) > 0), details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)), occurred_at TEXT NOT NULL DEFAULT (datetime('now')), legacy_source TEXT, legacy_id TEXT, CHECK ((legacy_source IS NULL AND legacy_id IS NULL) OR (legacy_source IS NOT NULL AND legacy_id IS NOT NULL)), UNIQUE (legacy_source, legacy_id));
```

**S1-04 — Vérifier avant d'ajouter `orders.customer_id`**

```sql
SELECT name FROM pragma_table_info('orders') WHERE name = 'customer_id';
```

Attendu : aucune ligne. Si la colonne existe déjà et est compatible, passez à S1-06.

**S1-05 — Ajouter `orders.customer_id`**

```sql
ALTER TABLE orders ADD COLUMN customer_id INTEGER REFERENCES customers(id) ON DELETE RESTRICT;
```

**S1-06 — Vérifier avant d'ajouter `orders.source`**

```sql
SELECT name FROM pragma_table_info('orders') WHERE name = 'source';
```

Attendu : aucune ligne. Si la colonne existe déjà et est compatible, passez à S1-08.

**S1-07 — Ajouter `orders.source`**

```sql
ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy_unknown' CHECK (source IN ('website', 'instagram', 'admin', 'legacy_unknown'));
```

**S1-08 à S1-10 — Index de la migration 0001**

```sql
CREATE INDEX IF NOT EXISTS idx_customer_phones_normalized_phone ON customer_phones (normalized_phone);
```

```sql
CREATE INDEX IF NOT EXISTS idx_order_activity_order_occurred_at ON order_activity (order_id, occurred_at);
```

```sql
CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders (customer_id);
```

**S1-V — Vérification après l'étape 1**

```sql
SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('customers', 'customer_phones', 'order_activity')) AS new_tables, (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('idx_customer_phones_normalized_phone', 'idx_order_activity_order_occurred_at', 'idx_orders_customer_id')) AS new_indexes, (SELECT COUNT(*) FROM pragma_table_info('orders') WHERE name IN ('customer_id', 'source')) AS new_order_columns, (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM order_items) AS order_items;
```

Attendu : `new_tables=3`, `new_indexes=3`, `new_order_columns=2`, `orders=278`, `order_items=424`.

## Étape 2 — migration 0002 : archivage des commandes

**S2-01 — Vérifier avant d'ajouter `orders.archived_at`**

```sql
SELECT name FROM pragma_table_info('orders') WHERE name = 'archived_at';
```

Attendu : aucune ligne. Si la colonne existe déjà et est compatible, passez à S2-03.

**S2-02 — Ajouter `orders.archived_at`**

```sql
ALTER TABLE orders ADD COLUMN archived_at TEXT;
```

**S2-03 — Index d'archivage**

```sql
CREATE INDEX IF NOT EXISTS idx_orders_archived_at ON orders (archived_at);
```

**S2-V — Vérification après l'étape 2**

```sql
SELECT (SELECT COUNT(*) FROM pragma_table_info('orders') WHERE name = 'archived_at') AS archived_column, (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_orders_archived_at') AS archived_index, (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM order_items) AS order_items;
```

Attendu : `archived_column=1`, `archived_index=1`, `orders=278`, `order_items=424`.

## Étape 3 — migration 0003 : suivi des expéditions Navex

Les contrôles P0-07 doivent toujours donner 550 codes non nuls et distincts. Ces tables ne créent aucune association commande-colis.

**S3-01 — `navex_shipments`**

```sql
CREATE TABLE IF NOT EXISTS navex_shipments (code TEXT NOT NULL PRIMARY KEY CHECK (length(trim(code)) > 0), designation TEXT, price_millimes INTEGER, phone TEXT, phone2 TEXT, parcel_date TEXT, provider_status_code INTEGER, provider_status_label TEXT, provider_status_at TEXT, last_synced_at TEXT, legacy_state TEXT, legacy_state_raw TEXT, legacy_state_changed_at TEXT, legacy_order_id INTEGER, motif TEXT, pending_first_seen_at TEXT, pending_last_seen_at TEXT, last_tracking_at TEXT, last_history_at TEXT, sync_generation INTEGER NOT NULL DEFAULT 0 CHECK (sync_generation >= 0), first_seen_at TEXT NOT NULL DEFAULT (datetime('now')), created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
```

**S3-02 — `navex_shipment_events`**

```sql
CREATE TABLE IF NOT EXISTS navex_shipment_events (id INTEGER PRIMARY KEY AUTOINCREMENT, shipment_code TEXT NOT NULL REFERENCES navex_shipments(code) ON DELETE RESTRICT, dedupe_key TEXT NOT NULL CHECK (length(trim(dedupe_key)) > 0), occurred_at TEXT, provider_status_code INTEGER, provider_status_label TEXT, motif_category TEXT CHECK (motif_category IS NULL OR motif_category IN ('disponible_demain', 'non_disponible', 'non_conforme', 'verifier_expediteur', 'non_serieux', 'autre')), recorded_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (shipment_code, dedupe_key));
```

**S3-03 — `navex_order_shipment_associations`**

```sql
CREATE TABLE IF NOT EXISTS navex_order_shipment_associations (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE RESTRICT, shipment_code TEXT NOT NULL REFERENCES navex_shipments(code) ON DELETE RESTRICT, association_status TEXT NOT NULL DEFAULT 'candidate' CHECK (association_status IN ('candidate', 'confirmed', 'rejected', 'closed')), associated_at TEXT NOT NULL DEFAULT (datetime('now')), associated_by TEXT NOT NULL CHECK (length(trim(associated_by)) > 0), association_reason TEXT NOT NULL CHECK (length(trim(association_reason)) > 0), closed_at TEXT, closed_by TEXT, closure_reason TEXT, CHECK ((association_status IN ('candidate', 'confirmed', 'rejected') AND closed_at IS NULL AND closed_by IS NULL AND closure_reason IS NULL) OR (association_status = 'closed' AND closed_at IS NOT NULL AND closed_by IS NOT NULL AND length(trim(closed_by)) > 0 AND closure_reason IS NOT NULL AND length(trim(closure_reason)) > 0)));
```

**S3-04 à S3-11 — Index de la migration 0003**

```sql
CREATE INDEX IF NOT EXISTS idx_navex_shipment_events_code_occurred ON navex_shipment_events (shipment_code, occurred_at);
```

```sql
CREATE INDEX IF NOT EXISTS idx_navex_order_shipment_history_order ON navex_order_shipment_associations (order_id, associated_at);
```

```sql
CREATE INDEX IF NOT EXISTS idx_navex_order_shipment_code_status ON navex_order_shipment_associations (shipment_code, association_status);
```

```sql
CREATE INDEX IF NOT EXISTS idx_navex_order_shipment_status_order ON navex_order_shipment_associations (association_status, order_id);
```

```sql
CREATE UNIQUE INDEX IF NOT EXISTS uq_navex_active_shipment_per_order ON navex_order_shipment_associations (order_id) WHERE association_status = 'confirmed';
```

```sql
CREATE UNIQUE INDEX IF NOT EXISTS uq_navex_active_order_per_shipment ON navex_order_shipment_associations (shipment_code) WHERE association_status = 'confirmed';
```

```sql
CREATE INDEX IF NOT EXISTS idx_navex_shipments_status_code ON navex_shipments (provider_status_code);
```

```sql
CREATE INDEX IF NOT EXISTS idx_navex_shipments_last_synced_at ON navex_shipments (last_synced_at);
```

**S3-12 — Backfill idempotent de `navex_parcels`**

Cette instruction reprend le backfill du module : les prix historiques en dinars sont convertis en millimes; `ON CONFLICT(code)` rend la reprise idempotente. Elle ne crée aucune ligne dans `navex_order_shipment_associations`.

```sql
INSERT INTO navex_shipments (code, phone, phone2, price_millimes, parcel_date, legacy_state, legacy_state_raw, legacy_state_changed_at, legacy_order_id, motif, first_seen_at, created_at, updated_at) SELECT code, phone, phone2, price * 1000, parcel_date, state, state_raw, state_changed_at, order_id, motif, first_seen_at, first_seen_at, updated_at FROM navex_parcels WHERE 1 ON CONFLICT(code) DO UPDATE SET phone = COALESCE(navex_shipments.phone, excluded.phone), phone2 = COALESCE(NULLIF(navex_shipments.phone2, ''), excluded.phone2), price_millimes = COALESCE(navex_shipments.price_millimes, excluded.price_millimes), parcel_date = COALESCE(navex_shipments.parcel_date, excluded.parcel_date), legacy_state = COALESCE(navex_shipments.legacy_state, excluded.legacy_state), legacy_state_raw = COALESCE(NULLIF(navex_shipments.legacy_state_raw, ''), excluded.legacy_state_raw), legacy_state_changed_at = COALESCE(navex_shipments.legacy_state_changed_at, excluded.legacy_state_changed_at), legacy_order_id = COALESCE(navex_shipments.legacy_order_id, excluded.legacy_order_id), motif = COALESCE(NULLIF(navex_shipments.motif, ''), excluded.motif);
```

**S3-V — Vérification après l'étape 3**

```sql
SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('navex_shipments', 'navex_shipment_events', 'navex_order_shipment_associations')) AS shipment_tables, (SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('idx_navex_shipment_events_code_occurred', 'idx_navex_order_shipment_history_order', 'idx_navex_order_shipment_code_status', 'idx_navex_order_shipment_status_order', 'uq_navex_active_shipment_per_order', 'uq_navex_active_order_per_shipment', 'idx_navex_shipments_status_code', 'idx_navex_shipments_last_synced_at')) AS shipment_indexes, (SELECT COUNT(*) FROM navex_parcels) AS legacy_rows, (SELECT COUNT(*) FROM navex_shipments) AS shipment_rows, (SELECT COUNT(shipment.code) FROM navex_parcels AS legacy LEFT JOIN navex_shipments AS shipment ON shipment.code = legacy.code) AS matched_rows, (SELECT COUNT(*) FROM navex_order_shipment_associations) AS associations, (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM order_items) AS order_items;
```

Attendu : `shipment_tables=3`, `shipment_indexes=8`, `legacy_rows=550`, `shipment_rows=550`, `matched_rows=550`, `associations=0`, `orders=278`, `order_items=424`.

## Étape finale — contrôles après

Arrêtez si les comptes de commandes, articles ou produits ont changé pendant l'opération.

**F-01 — Comptes conservés**

```sql
SELECT 'orders' AS table_name, COUNT(*) AS row_count FROM orders UNION ALL SELECT 'order_items', COUNT(*) FROM order_items UNION ALL SELECT 'navex_parcels', COUNT(*) FROM navex_parcels UNION ALL SELECT 'products', COUNT(*) FROM products ORDER BY table_name;
```

Attendu : `orders=278`, `order_items=424`, `navex_parcels=550`, `products=14`.

**F-02 — Six tables créées**

```sql
SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('customers', 'customer_phones', 'order_activity', 'navex_shipments', 'navex_shipment_events', 'navex_order_shipment_associations') ORDER BY name;
```

Attendu : les six noms.

**F-03 — Une expédition par colis historique**

```sql
SELECT (SELECT COUNT(*) FROM navex_parcels) AS legacy_rows, (SELECT COUNT(*) FROM navex_shipments) AS shipment_rows;
```

Attendu : `legacy_rows=550`, `shipment_rows=550`.

**F-04 — Aucune association créée automatiquement**

```sql
SELECT COUNT(*) AS associations, COALESCE(SUM(CASE WHEN association_status = 'confirmed' THEN 1 ELSE 0 END), 0) AS confirmed_associations FROM navex_order_shipment_associations;
```

Attendu : `associations=0`, `confirmed_associations=0`.

**F-05 — Réglage des clés étrangères inchangé**

```sql
PRAGMA foreign_keys;
```

Attendu : même valeur que P0-03 si la console réutilise la même connexion. Ne modifiez pas le PRAGMA pour forcer une correspondance.

**F-06 — Aucune violation référentielle**

```sql
PRAGMA foreign_key_check;
```

Attendu : aucune ligne.

## À faire plus tard avec le lanceur

Les deux triggers suivants font partie de la migration 0003, mais sont volontairement exclus des étapes manuelles. Ils rendent `navex_shipment_events` append-only; avant leur création, les événements ne sont pas protégés contre UPDATE/DELETE. Le lanceur vérifie leurs définitions exactes et les crée dans sa transaction de migration. Ne commencez pas à enregistrer des événements avant que le lanceur ait créé et vérifié ces triggers.

**T-01 — Refuser les mises à jour d'événements**

```sql
CREATE TRIGGER IF NOT EXISTS navex_shipment_events_prevent_update BEFORE UPDATE ON navex_shipment_events BEGIN SELECT RAISE(ABORT, 'navex_shipment_events is append-only'); END;
```

**T-02 — Refuser les suppressions d'événements**

```sql
CREATE TRIGGER IF NOT EXISTS navex_shipment_events_prevent_delete BEFORE DELETE ON navex_shipment_events BEGIN SELECT RAISE(ABORT, 'navex_shipment_events is append-only'); END;
```

## En cas d'erreur

- **Étape 0 :** ne faites aucune écriture. Si un compte, une définition, une colonne, une table ou l'intégrité référentielle diffère des résultats attendus, arrêtez et faites examiner l'écart.
- **Étape 1 :** arrêtez au premier échec. Pour un `ALTER TABLE`, relancez `pragma_table_info`; si la colonne existe déjà, vérifiez sa définition puis passez à la suivante seulement si elle est compatible. Pour un objet existant, ne comptez pas sur `IF NOT EXISTS` pour vérifier sa définition.
- **Étape 2 :** même règle : contrôlez `archived_at` et l'index; ne répétez pas l'ALTER si la colonne est déjà présente.
- **Étape 3 :** si la validation des codes échoue, n'exécutez pas le backfill. Si une instruction échoue après création partielle, arrêtez; vérifiez les objets un par un avant toute reprise. Le backfill peut être relancé grâce à `ON CONFLICT(code)`, mais seulement après validation des définitions et du compte source.
- **Contrôles finaux :** ne supprimez pas de lignes préexistantes pour faire passer les comptes. Une différence de comptes ou toute ligne de `foreign_key_check` nécessite une investigation et une correction ciblée.
- **Ledger :** aucune étape de ce guide ne crée `schema_migrations` ni n'enregistre les versions/checksums. Ne déclarez pas la migration terminée dans le registre du projet.

### Retour arrière

Aucune instruction `DELETE` n'est fournie. N'effectuez un retour arrière qu'avant toute écriture applicative dans les nouvelles tables. Les `DROP` ci-dessous ne concernent que les objets créés par ce guide. Après le backfill, `DROP TABLE navex_shipments` supprime les 550 copies importées, mais laisse les 550 lignes de `navex_parcels` intactes. Si aucune ligne, même copiée, ne doit être supprimée, ne faites pas de retour arrière après S3-12 : corrigez en avant.

Ne supprimez pas `customers` : la colonne conservée `orders.customer_id` référence cette table. Les colonnes `customer_id`, `source` et `archived_at` restent dans `orders`.

**R-01 — Retirer l'index d'archivage**

```sql
DROP INDEX IF EXISTS idx_orders_archived_at;
```

**R-02 — Retirer l'index client**

```sql
DROP INDEX IF EXISTS idx_orders_customer_id;
```

**R-03 — Retirer les associations avant leurs tables référencées**

```sql
DROP TABLE IF EXISTS navex_order_shipment_associations;
```

**R-04**

```sql
DROP TABLE IF EXISTS navex_shipment_events;
```

**R-05**

```sql
DROP TABLE IF EXISTS navex_shipments;
```

**R-06**

```sql
DROP TABLE IF EXISTS order_activity;
```

**R-07**

```sql
DROP TABLE IF EXISTS customer_phones;
```

Les index des tables supprimées sont supprimés avec leurs tables. `customers` est conservée comme cible de la clé étrangère laissée par `orders.customer_id`.

## Correspondance des instructions avec le code source

Les contrôles de compte et de schéma sont des vérifications opérateur, pas des instructions des migrations; les comptes attendus viennent des résultats fournis avant migration. Les instructions d'écriture sont reprises des modules indiqués. `IF NOT EXISTS` et les requêtes de précontrôle sont des adaptations console pour la reprise manuelle; les migrations d'origine valident les définitions avant d'agir.

| Instructions | Migration d'origine et fichier:ligne |
|---|---|
| P0-01, F-01 | Comptes attendus fournis par Fasrod; aucun compte fixe dans les migrations. Comptage utilisé par `scripts/migration-runner.mjs:931-965`. |
| P0-02 | Inspection de schéma du lanceur : `scripts/migration-runner.mjs:155-165`, `scripts/migration-runner.mjs:404`. |
| P0-04, F-02 | Tables définies dans `scripts/migrations/0001_central_order_foundation.mjs:8`, `scripts/migrations/0001_central_order_foundation.mjs:27`, `scripts/migrations/0001_central_order_foundation.mjs:62`, `scripts/migrations/0003_navex_shipment_tracking.mjs:8`, `scripts/migrations/0003_navex_shipment_tracking.mjs:66`, `scripts/migrations/0003_navex_shipment_tracking.mjs:108`. |
| P0-05 | Détection/validation du ledger : `scripts/migration-runner.mjs:774-820`. |
| P0-06 | Colonnes ajoutées : `scripts/migrations/0001_central_order_foundation.mjs:110-123`, `scripts/migrations/0002_order_archival.mjs:6-10`. |
| P0-08, F-06 | Contrôle opérateur d'intégrité référentielle; clés déclarées dans `scripts/migrations/0001_central_order_foundation.mjs:29`, `scripts/migrations/0001_central_order_foundation.mjs:64`, `scripts/migrations/0003_navex_shipment_tracking.mjs:66`, `scripts/migrations/0003_navex_shipment_tracking.mjs:110`. |
| S1-V, S2-V, S3-V, F-03, F-04 | Vérifications console dérivées des modules de migration; le lanceur applique les écritures et validations dans `scripts/migration-runner.mjs:903-1005`, `scripts/migration-runner.mjs:1339-1391`. |
| P0-03, F-05 | Lecture inchangée de `PRAGMA foreign_keys` : `scripts/migrate.mjs:149-151`, `scripts/migration-runner.mjs:1583-1584`. |
| P0-07 | `scripts/migrations/0003_navex_shipment_tracking.mjs:289-302`. |
| S1-01 | `scripts/migrations/0001_central_order_foundation.mjs:6-26`. |
| S1-02 | `scripts/migrations/0001_central_order_foundation.mjs:27-61`. |
| S1-03 | `scripts/migrations/0001_central_order_foundation.mjs:62-107`. |
| S1-04 à S1-05 | `scripts/migrations/0001_central_order_foundation.mjs:110-116`. |
| S1-06 à S1-07 | `scripts/migrations/0001_central_order_foundation.mjs:117-123`. |
| S1-08 à S1-10 | `scripts/migrations/0001_central_order_foundation.mjs:127-154`. |
| S1-V | Tables, colonnes et index : `scripts/migrations/0001_central_order_foundation.mjs:6-154`. |
| S2-01 à S2-02 | `scripts/migrations/0002_order_archival.mjs:6-10`. |
| S2-03 | `scripts/migrations/0002_order_archival.mjs:11-21`. |
| S2-V | `scripts/migrations/0002_order_archival.mjs:6-21`. |
| S3-01 | `scripts/migrations/0003_navex_shipment_tracking.mjs:6-65`. |
| S3-02 | `scripts/migrations/0003_navex_shipment_tracking.mjs:66-107`. |
| S3-03 | `scripts/migrations/0003_navex_shipment_tracking.mjs:108-162`. |
| S3-04 à S3-11 | `scripts/migrations/0003_navex_shipment_tracking.mjs:165-222`. |
| S3-12 | `scripts/migrations/0003_navex_shipment_tracking.mjs:251-279`. |
| S3-V | `scripts/migrations/0003_navex_shipment_tracking.mjs:6-222`, `scripts/migrations/0003_navex_shipment_tracking.mjs:301-314`. |
| T-01 | `scripts/migrations/0003_navex_shipment_tracking.mjs:231`. |
| T-02 | `scripts/migrations/0003_navex_shipment_tracking.mjs:242`. |
| R-01 à R-02 | Indexs ajoutés par `scripts/migrations/0001_central_order_foundation.mjs:127-143` et `scripts/migrations/0002_order_archival.mjs:11-21`. |
| R-03 à R-05 | Tables ajoutées par `scripts/migrations/0003_navex_shipment_tracking.mjs:6-162`. |
| R-06 à R-07 | Tables ajoutées par `scripts/migrations/0001_central_order_foundation.mjs:27-107`. |
| Écart ledger/batch et diagnostics | `planSql` de `scripts/migrations/0001_central_order_foundation.mjs:148-155`, `scripts/migrations/0002_order_archival.mjs:16-23`, `scripts/migrations/0003_navex_shipment_tracking.mjs:321-327`; batch, empreintes préalables et vérification post-batch : `scripts/migration-runner.mjs:903-1000`; backfill et contrôle de couverture : `scripts/migration-runner.mjs:1336-1375`; batch central : `scripts/central-order-migrations.mjs:206`. |
