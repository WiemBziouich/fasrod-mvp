import db from "@/lib/db";
import { importPendingShipmentsWithDb } from "@/lib/navex-pending-import-core.mjs";
import type { NavexPendingResponse } from "@/lib/navex/client";

export function importPendingShipments(
  payload: NavexPendingResponse,
  options: { now?: Date } = {}
) {
  return importPendingShipmentsWithDb(db, payload, options);
}
