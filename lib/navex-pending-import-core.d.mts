export type PendingShipmentRecordResult = {
  index: number;
  code?: string;
  status: "imported" | "already_existed" | "rejected";
  reason?: string;
};

export type PendingShipmentImportResult = {
  received: number;
  declaredTotal: number;
  totalMismatch: boolean;
  imported: number;
  alreadyExisted: number;
  rejected: number;
  records: PendingShipmentRecordResult[];
};

export function importPendingShipmentsWithDb(
  database: typeof import("./db").default,
  payload: import("./navex/client-core.mjs").NavexPendingResponse,
  options?: { now?: Date }
): Promise<PendingShipmentImportResult>;
