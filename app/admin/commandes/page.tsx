
import db from "@/lib/db";
import AdminOrdersTable from "@/components/AdminOrdersTable";
import AdminNav from "@/components/AdminNav";
import NavexSyncPanel from "@/components/NavexSyncPanel";
import OldExportedOrdersCleanup from "@/components/OldExportedOrdersCleanup";
import ExportCsvButton from "@/components/ExportCsvButton";
import ExportBatchesPanel from "@/components/ExportBatchesPanel";
import OrderReviewQueue from "@/components/OrderReviewQueue";
import {
  EXPORTABLE_ORDER_STATUSES,
  normalizeTunisiaPhone,
  basketsMatch,
  type BasketItem,
  type OrderStatus,
} from "@/lib/duplicate-orders.mjs";
import { getProducts } from "@/lib/products";
import {
  getCustomerHistory,
  type CustomerHistory,
} from "@/lib/customer-history";
import {
  EXPORTED_ORDER_REVIEW_DAYS,
  IGNORED_PARCEL_MOTIF,
  OPEN_PARCEL_REVIEW_DAYS,
  OPEN_PARCEL_STATES,
} from "@/lib/risk-config";
import { isOpenParcelRisk } from "@/lib/customer-risk.mjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

type Order = {
  id: number;
  created_at: string;
  name: string;
  phone: string;
  phone2: string;
  governorate: string;
  city: string;
  address: string;
  designation: string;
  item_price: number;
  total: number;
  exported_at: string | null;
  export_batch_id: number | null;
  duplicate_status: OrderStatus;
  duplicate_of: number | null;
  review_decision: string;
  items: ComparedItem[];
};

type ComparedItem = BasketItem & {
  product_name: string;
};

type OrderSummary = {
  id: number;
  created_at: string;
  name: string;
  phone: string;
  phone2: string;
  duplicate_of: number | null;
  items: ComparedItem[];
};

type DailyOrderCount = {
  day: string;
  count: number;
};

function isMissingExportBatchSchema(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /no such (?:table|column).*?(?:export_batches|export_batch_id|import_confirmed_at)/i.test(
    message
  );
}

export default async function AdminOrdersPage() {
  let hasReviewReason = false;
  let hasReviewDecision = false;

  try {
    const orderColumns = await db.execute("PRAGMA table_info(orders)");
    const columnNames = new Set(
      orderColumns.rows.map((column) => String(column.name))
    );
    hasReviewReason = columnNames.has("review_reason");
    hasReviewDecision = columnNames.has("review_decision");
  } catch {
    hasReviewReason = false;
    hasReviewDecision = false;
  }

  const reviewReasonColumn = hasReviewReason
    ? "review_reason"
    : "'' AS review_reason";

  const reviewDecisionColumn = hasReviewDecision
    ? "review_decision"
    : "'' AS review_decision";

  const unresolvedReviewFilter = hasReviewDecision
    ? "AND COALESCE(review_decision, '') <> 'rejected'"
    : "";

  const [
    result,
    reviewResult,
    exportCountResult,
    batchesResult,
    dailyResult,
  ] = await Promise.all([
    // Load the complete order history, newest first.
    db.execute("SELECT * FROM orders ORDER BY id DESC"),

    db.execute(`
      SELECT id, created_at, name, phone, phone2, total, duplicate_of,
        ${reviewReasonColumn}, ${reviewDecisionColumn}
      FROM orders
      WHERE duplicate_status = 'pending_review'
        ${unresolvedReviewFilter}
      ORDER BY created_at DESC, id DESC
    `),

    db.execute({
      sql: `
        SELECT COUNT(*) AS count
        FROM orders
        WHERE exported_at IS NULL
          AND duplicate_status IN (${EXPORTABLE_ORDER_STATUSES.map(() => "?").join(", ")})
      `,
      args: [...EXPORTABLE_ORDER_STATUSES],
    }),

    db
      .execute(
        "SELECT id, created_at, order_count, confirmed_at FROM export_batches ORDER BY id DESC LIMIT 10"
      )
      .catch((error) => {
        if (!isMissingExportBatchSchema(error)) throw error;
        console.warn("Export-batch migration is required to list batches.");
        return null;
      }),

    // Count orders for each day over the last 7 days.
    db.execute(`
      SELECT date(created_at) AS day, COUNT(*) AS count
      FROM orders
      WHERE date(created_at) >= date('now', '-6 days')
      GROUP BY date(created_at)
      ORDER BY day DESC
    `),
  ]);

  const mapOrder = (row: (typeof result.rows)[number]): Order => {
    const value = row as unknown as Record<string, unknown>;

    return {
      id: Number(value.id),
      created_at: String(value.created_at ?? ""),
      name: String(value.name ?? ""),
      phone: String(value.phone ?? ""),
      phone2: String(value.phone2 ?? ""),
      governorate: String(value.governorate ?? ""),
      city: String(value.city ?? ""),
      address: String(value.address ?? ""),
      designation: String(value.designation ?? ""),
      item_price: Number(value.item_price ?? 0),
      total: Number(value.total ?? 0),
      exported_at: value.exported_at == null ? null : String(value.exported_at),
      export_batch_id:
        value.export_batch_id == null ? null : Number(value.export_batch_id),
      duplicate_status: String(value.duplicate_status) as OrderStatus,
      duplicate_of: value.duplicate_of == null ? null : Number(value.duplicate_of),
      review_decision: String(value.review_decision ?? ""),
      items: [],
    };
  };

  const rows: Order[] = result.rows.map(mapOrder);

  const products = await getProducts(true);

  // Load order items in batches to avoid SQLite parameter limits.
  const orderIds = rows.map((order) => order.id);
  const ordersById = new Map(rows.map((order) => [order.id, order]));

  for (let offset = 0; offset < orderIds.length; offset += 500) {
    const batch = orderIds.slice(offset, offset + 500);
    const placeholders = batch.map(() => "?").join(", ");

    const itemResult = await db.execute({
      sql: `
        SELECT order_id, product_id, product_name, color, size, qty
        FROM order_items
        WHERE order_id IN (${placeholders})
        ORDER BY order_id, id
      `,
      args: batch,
    });

    for (const row of itemResult.rows) {
      const value = row as unknown as Record<string, unknown>;
      const order = ordersById.get(Number(value.order_id));

      if (order) {
        order.items.push({
          product_id: String(value.product_id),
          product_name: String(value.product_name ?? ""),
          color: String(value.color),
          size: String(value.size),
          qty: Number(value.qty),
        });
      }
    }
  }

  const reviewOrders = reviewResult.rows.map((row) => {
    const value = row as unknown as Record<string, unknown>;

    return {
      id: Number(value.id),
      created_at: String(value.created_at ?? ""),
      name: String(value.name ?? ""),
      phone: String(value.phone ?? ""),
      phone2: String(value.phone2 ?? ""),
      total: Number(value.total ?? 0),
      duplicate_of: value.duplicate_of == null ? null : Number(value.duplicate_of),
      review_reason: String(value.review_reason ?? ""),
    };
  });

  const reviewDetails = await Promise.all(
    reviewOrders.map(async (order, index) => {
      if (index >= 20) return {} as Record<string, string>;

      const details: Record<string, string> = {};

      const reasons = order.review_reason
        .split(",")
        .map((reason) => reason.trim())
        .filter(Boolean);

      let history: CustomerHistory | null = null;

      try {
        history = await getCustomerHistory([order.phone, order.phone2]);
      } catch {
        history = null;
      }

      for (const reason of reasons) {
        const relatedOrder = history?.orders.find(
          (item) => item.id === order.duplicate_of
        );

        if (reason === "same_basket" || reason === "recent_phone") {
          details[reason] = relatedOrder
            ? `Commande #${relatedOrder.id} · ${relatedOrder.date} · ${order.phone}`
            : `Téléphone ${order.phone} · commande ${order.created_at}`;
        } else if (reason === "flagged_phone") {
          const flag = history?.flaggedPhones[0];

          details[reason] = flag
            ? `Téléphone ${flag.phone} · signalé le ${flag.created_at}`
            : `Téléphone ${order.phone} · commande ${order.created_at}`;
        } else if (reason === "previous_return") {
          const parcel = history?.recentReturns[0];

          details[reason] = parcel
            ? `Colis ${parcel.code} · ${parcel.date ?? "date inconnue"} · ${order.phone}`
            : `Téléphone ${order.phone} · commande ${order.created_at}`;
        } else if (reason === "open_parcel") {
          const parcel = history?.parcels.find((item) =>
            isOpenParcelRisk(item, {
              openStates: OPEN_PARCEL_STATES,
              ignoredMotif: IGNORED_PARCEL_MOTIF,
              days: OPEN_PARCEL_REVIEW_DAYS,
            })
          );

          const exportedOrder = history?.orders.find((item) => {
            if (!item.exported_at) return false;

            const timestamp = Date.parse(item.exported_at.replace(" ", "T"));

            return (
              Number.isFinite(timestamp) &&
              timestamp <= Date.now() &&
              timestamp >=
                Date.now() - EXPORTED_ORDER_REVIEW_DAYS * 24 * 60 * 60 * 1000
            );
          });

          details[reason] = parcel
            ? `Colis ${parcel.code} · ${parcel.date ?? "date inconnue"} · ${order.phone}`
            : exportedOrder
              ? `Commande #${exportedOrder.id} · exportée le ${exportedOrder.exported_at} · ${order.phone}`
              : `Téléphone ${order.phone} · commande ${order.created_at}`;
        }
      }

      return details;
    })
  );

  const comparedOrderIds = Array.from(
    new Set(
      reviewOrders.flatMap((order) =>
        order.duplicate_of === null
          ? [order.id]
          : [order.id, order.duplicate_of]
      )
    )
  );

  const comparedOrders = new Map<number, OrderSummary>();

  for (let offset = 0; offset < comparedOrderIds.length; offset += 500) {
    const batch = comparedOrderIds.slice(offset, offset + 500);
    const placeholders = batch.map(() => "?").join(", ");

    const comparedResult = await db.execute({
      sql: `
        SELECT id, created_at, name, phone, phone2, duplicate_of
        FROM orders
        WHERE id IN (${placeholders})
      `,
      args: batch,
    });

    for (const row of comparedResult.rows) {
      const value = row as unknown as Record<string, unknown>;
      const id = Number(value.id);

      comparedOrders.set(id, {
        id,
        created_at: String(value.created_at ?? ""),
        name: String(value.name ?? ""),
        phone: String(value.phone ?? ""),
        phone2: String(value.phone2 ?? ""),
        duplicate_of: value.duplicate_of == null ? null : Number(value.duplicate_of),
        items: [],
      });
    }
  }

  for (let offset = 0; offset < comparedOrderIds.length; offset += 500) {
    const batch = comparedOrderIds.slice(offset, offset + 500);
    const placeholders = batch.map(() => "?").join(", ");

    const itemResult = await db.execute({
      sql: `
        SELECT order_id, product_id, product_name, color, size, qty
        FROM order_items
        WHERE order_id IN (${placeholders})
        ORDER BY order_id, id
      `,
      args: batch,
    });

    for (const row of itemResult.rows) {
      const value = row as unknown as Record<string, unknown>;
      const order = comparedOrders.get(Number(value.order_id));

      if (order) {
        order.items.push({
          product_id: String(value.product_id),
          product_name: String(value.product_name),
          color: String(value.color),
          size: String(value.size),
          qty: Number(value.qty),
        });
      }
    }
  }

  const pendingReviewOrders = reviewOrders.map((order, index) => {
    const comparedOrder = comparedOrders.get(order.id);

    const candidate =
      order.duplicate_of === null
        ? null
        : comparedOrders.get(order.duplicate_of) ?? null;

    const orderPhones = [order.phone, order.phone2]
      .map(normalizeTunisiaPhone)
      .filter((phone): phone is string => phone !== null);

    const candidatePhones = [candidate?.phone, candidate?.phone2]
      .map(normalizeTunisiaPhone)
      .filter((phone): phone is string => phone !== null);

    return {
      ...order,
      review_details: reviewDetails[index],
      items: comparedOrder?.items ?? [],
      candidate,
      phoneMatch: orderPhones.some((phone) => candidatePhones.includes(phone)),
      cartMatch:
        candidate !== null &&
        basketsMatch(comparedOrder?.items ?? [], candidate.items),
    };
  });

  const exportCount = Number(
    (exportCountResult.rows[0] as unknown as { count?: number })?.count ?? 0
  );

  const batches = (batchesResult?.rows ?? []).map((row) => {
    const value = row as unknown as Record<string, unknown>;

    return {
      id: Number(value.id),
      created_at: String(value.created_at ?? ""),
      order_count: Number(value.order_count ?? 0),
      confirmed_at:
        value.confirmed_at == null ? null : String(value.confirmed_at),
    };
  });

  // Build the last 7 calendar-day cards, including days with zero orders.
  const dailyCounts = new Map<string, number>(
    dailyResult.rows.map((row) => {
      const value = row as unknown as Record<string, unknown>;

      return [
        String(value.day),
        Number(value.count ?? 0),
      ];
    })
  );

  const today = new Date();
  const todayUtc = Date.UTC(
    today.getUTCFullYear(),
    today.getUTCMonth(),
    today.getUTCDate()
  );

  const dailyStats: DailyOrderCount[] = Array.from(
    { length: 7 },
    (_, index) => {
      const date = new Date(todayUtc - index * 24 * 60 * 60 * 1000);
      const day = date.toISOString().slice(0, 10);

      return {
        day,
        count: dailyCounts.get(day) ?? 0,
      };
    }
  );

  const cell: React.CSSProperties = {
    padding: "13px 14px",
    textAlign: "left",
    verticalAlign: "top",
    borderBottom: "1px solid #eee",
    fontSize: 13,
    lineHeight: 1.5,
  };

  const header: React.CSSProperties = {
    ...cell,
    background: "#f5f5f4",
    color: "#57534e",
    fontSize: 11,
    fontWeight: 700,
    textTransform: "uppercase",
    letterSpacing: ".04em",
    whiteSpace: "nowrap",
  };

  return (
    <main className="wrap">
      <AdminNav />

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 16,
          marginBottom: 24,
        }}
      >
        <div>
          <h1 style={{ margin: 0, fontSize: 28 }}>Commandes</h1>
          <p style={{ color: "#78716c", margin: "7px 0 0", fontSize: 14 }}>
            Historique complet des commandes
          </p>
        </div>

        <div
          style={{
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <span
            style={{
              background: "#fff7ed",
              color: "#9a3412",
              border: "1px solid #fed7aa",
              padding: "9px 12px",
              borderRadius: 9,
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            {exportCount} à exporter
          </span>

          <ExportCsvButton className="btn">
            Exporter CSV Navex
          </ExportCsvButton>

          <ExportCsvButton
            includeAll
            style={{
              padding: "10px 12px",
              border: "1px solid #d6d3d1",
              borderRadius: 9,
              color: "#292524",
              textDecoration: "none",
              fontSize: 13,
              fontWeight: 600,
              background: "#fff",
            }}
          >
            Tout réexporter
          </ExportCsvButton>
        </div>
      </div>

      {/* General order statistics */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit,minmax(160px,1fr))",
          gap: 12,
          marginBottom: 22,
        }}
      >
        <div
          style={{
            background: "#fff",
            border: "1px solid #e7e5e4",
            borderRadius: 12,
            padding: 17,
          }}
        >
          <p style={{ margin: 0, color: "#78716c", fontSize: 13 }}>
            Total des commandes
          </p>
          <strong
            style={{ display: "block", marginTop: 8, fontSize: 27 }}
          >
            {rows.length}
          </strong>
        </div>

        <div
          style={{
            background: "#fff",
            border: "1px solid #e7e5e4",
            borderRadius: 12,
            padding: 17,
          }}
        >
          <p style={{ margin: 0, color: "#78716c", fontSize: 13 }}>
            En attente d’export
          </p>
          <strong
            style={{ display: "block", marginTop: 8, fontSize: 27 }}
          >
            {exportCount}
          </strong>
        </div>
      </div>

      {/* Daily order statistics */}
      <section style={{ marginBottom: 24 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
            marginBottom: 12,
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18 }}>
            Commandes par jour
          </h2>
          <span style={{ color: "#78716c", fontSize: 12 }}>
            Les 7 derniers jours
          </span>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit,minmax(115px,1fr))",
            gap: 10,
          }}
        >
          {dailyStats.map((stat, index) => {
            const date = new Date(`${stat.day}T00:00:00Z`);
            const label = date.toLocaleDateString("fr-FR", {
              weekday: "short",
              day: "2-digit",
              month: "short",
              timeZone: "UTC",
            });

            const isToday = index === 0;

            return (
              <div
                key={stat.day}
                style={{
                  background: isToday ? "#fff7ed" : "#fff",
                  border: isToday
                    ? "1px solid #fed7aa"
                    : "1px solid #e7e5e4",
                  borderRadius: 12,
                  padding: "14px 15px",
                }}
              >
                <p
                  style={{
                    margin: 0,
                    color: isToday ? "#9a3412" : "#78716c",
                    fontSize: 12,
                    fontWeight: 600,
                    textTransform: "capitalize",
                  }}
                >
                  {isToday ? "Aujourd’hui" : label}
                </p>

                <strong
                  style={{
                    display: "block",
                    marginTop: 7,
                    fontSize: 25,
                    color: "#292524",
                  }}
                >
                  {stat.count}
                </strong>

                <span style={{ color: "#78716c", fontSize: 11 }}>
                  {stat.count === 1 ? "commande" : "commandes"}
                </span>
              </div>
            );
          })}
        </div>
      </section>

      <p
        style={{
          color: "#78716c",
          fontSize: 13,
          marginBottom: 14,
        }}
      >
        Le prix exporté comprend les articles et les frais de livraison de 8 DT.
        Vérifiez les montants avant l’import Navex.
      </p>

      <ExportBatchesPanel batches={batches} />

      <NavexSyncPanel />

      <OldExportedOrdersCleanup />

      <OrderReviewQueue orders={pendingReviewOrders} />

      <AdminOrdersTable orders={rows} products={products} />
    </main>
  );
}
