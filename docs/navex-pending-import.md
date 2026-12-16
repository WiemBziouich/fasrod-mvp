# Navex pending shipment import

The pending client uses `POST /api/{token}/v1/post.php` with the form field
`getattente=1`, following the form-encoded request convention already used by
the Navex client. It parses the documented envelope (`status`, `total`, and
`colis`) but makes no live request by itself.

`importPendingShipmentsWithDb(database, payload, options)` is the isolated
database operation. The application wrapper is
`importPendingShipments(payload, options)`. A later route or sync job can call
`new ConfiguredNavexClient().getPendingShipments()` and pass its result to
`importPendingShipments(...)`.

The importer currently maps only documented `code_barre`, `designation`, and
numeric `prix` to existing `navex_shipments` columns. Because the pending
endpoint's price denomination is unverified, `prix` is validated but not stored;
the record result includes `price_unit_unverified`. Shipment codes are trimmed
and rely on the table's primary key for conflict handling. Rejected records
receive value-free reasons; a `total`/`colis.length` mismatch is reported in the
result while valid records are processed. No order association, tracking status,
or shipment event is written or changed.

Migration 0003 converts the legacy `navex_parcels.price` to
`navex_shipments.price_millimes` with `price * 1000`, and its SQL comment says
the legacy price is whole dinars. That establishes the legacy migration's
convention only; it does not establish the pending endpoint's `prix` unit.
Phone and parcel-date source field names and types are not documented in the
available response sample, so those mappings are intentionally absent. Unknown
provider fields are ignored; there is no raw JSON column in migration 0003, and
no schema change is included.

On a code conflict, the importer attempts `INSERT ... ON CONFLICT(code) DO
NOTHING RETURNING code`; a returned row means inserted. If no row is returned,
it runs a separate update for non-tracking fields and refreshes
`pending_last_seen_at` in the same write transaction. `pending_first_seen_at`
is set only on initial insert. Tracking/status columns, tracking timestamps,
events, and associations are not part of that update. Identical repeated
imports therefore refresh observation/update timestamps while leaving shipment
tracking data unchanged.

Persistence uses `database.batch(statements, "write")`, with at most 50
distinct valid shipments (100 SQL statements) per batch. A failed batch is
atomic: that batch's writes are rolled back, previously successful batches may
remain committed, and later batches are not attempted. The thrown error reports
the batch number/count and the response-record range, without exposing SQL
values or provider data.

Before live integration, obtain a redacted complete `colis` record to confirm
optional fields, phone/date mappings, and price units. Also verify the
form-encoding convention against a provider response; this implementation only
reuses the existing client convention and uses mocked responses in tests.
