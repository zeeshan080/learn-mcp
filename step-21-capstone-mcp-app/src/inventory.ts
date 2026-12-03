/**
 * Stockroom Inventory: products, suppliers, locations and stock (core).
 *
 * Every function takes a `db` that forTenant() opened for ONE company (row-level security is on
 * for that transaction) and also filters by org_id itself: two locks, so a missing WHERE can't
 * leak, and a missing policy can't either. Stock on hand is always computed from the
 * append-only stock_movements, never stored.
 */
import type { Db } from "./db";

/** A problem the person (or the model) can fix: an unknown name, too little stock. Shown as-is. */
export class InventoryError extends Error {}

export const UNITS = ["pcs", "kg", "litre", "box", "carton", "pack"] as const;
export const MOVEMENT_KINDS = ["sale", "count", "adjustment"] as const;

const round2 = (n: number) => Math.round(n * 100) / 100;

// ---- Finding things by what people call them ----

export interface ProductRow { product_id: string; sku: string; name: string; unit: string; unit_cost: number; reorder_point: number; reorder_qty: number; supplier_id: string | null; active: boolean }

/** A product by SKU (any case) or exact name (any case). Unknown: a fixable error with suggestions. */
export async function findProduct(db: Db, orgId: string, ref: string): Promise<ProductRow> {
  const { rows } = await db.query<ProductRow>(
    `SELECT product_id::text, sku, name, unit, unit_cost::float8 AS unit_cost, reorder_point, reorder_qty, supplier_id::text, active
       FROM products WHERE org_id = $1 AND (sku = upper($2) OR lower(name) = lower($2))`,
    [orgId, ref.trim()],
  );
  if (rows[0]) return rows[0];
  const like = await db.query<{ label: string }>(
    "SELECT sku || ' ' || name AS label FROM products WHERE org_id = $1 AND (name ILIKE '%' || $2 || '%' OR sku ILIKE '%' || $2 || '%') ORDER BY name LIMIT 5",
    [orgId, ref.trim().split(/\s+/)[0] ?? ref],
  );
  throw new InventoryError(`No product is called or numbered '${ref}'.${like.rows.length ? ` Did you mean: ${like.rows.map((r) => r.label).join("; ")}?` : " Use get_stock_levels to see your products."}`);
}

export async function findSupplier(db: Db, orgId: string, name: string): Promise<{ supplier_id: string; name: string; email: string | null; lead_time_days: number }> {
  const { rows } = await db.query<{ supplier_id: string; name: string; email: string | null; lead_time_days: number }>(
    "SELECT supplier_id::text, name, email, lead_time_days FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)",
    [orgId, name.trim()],
  );
  if (rows[0]) return rows[0];
  const all = await db.query<{ name: string }>("SELECT name FROM suppliers WHERE org_id = $1 ORDER BY name LIMIT 20", [orgId]);
  throw new InventoryError(`No supplier is called '${name}'. Your suppliers are: ${all.rows.map((r) => r.name).join(", ") || "(none yet: add one with add_supplier)"}.`);
}

/** A location by name; without a name, the company's first location (its main stockroom). */
export async function findLocation(db: Db, orgId: string, name?: string): Promise<{ location_id: string; name: string }> {
  const { rows } = await db.query<{ location_id: string; name: string }>(
    name
      ? "SELECT location_id::text, name FROM locations WHERE org_id = $1 AND lower(name) = lower($2)"
      : "SELECT location_id::text, name FROM locations WHERE org_id = $1 ORDER BY location_id LIMIT 1",
    name ? [orgId, name.trim()] : [orgId],
  );
  if (rows[0]) return rows[0];
  const all = await db.query<{ name: string }>("SELECT name FROM locations WHERE org_id = $1 ORDER BY location_id", [orgId]);
  throw new InventoryError(name ? `No location is called '${name}'. Your locations are: ${all.rows.map((r) => r.name).join(", ")}.` : "Your company has no stock locations yet.");
}

// ---- Stock levels (the stock table) ----

export type StockStatus = "ok" | "low" | "out";
export interface StockRow { sku: string; product: string; unit: string; on_hand: number; on_order: number; reorder_point: number; reorder_qty: number; status: StockStatus; supplier: string | null; unit_cost: number }

/**
 * Stock on hand per product (all locations, or one), what's already on order (open purchase
 * orders not yet received) and the status against the reorder point. Low means at or below
 * the reorder point; out means nothing on hand.
 */
export async function stockLevels(db: Db, input: { orgId: string; search?: string; status?: "low" | "out" | "low_or_out"; location?: string; supplier?: string; limit: number; offset?: number }) {
  const location = input.location ? await findLocation(db, input.orgId, input.location) : null;
  const supplier = input.supplier ? await findSupplier(db, input.orgId, input.supplier) : null;
  const { rows } = await db.query<StockRow & { total: number }>(
    `WITH levels AS (
       SELECT p.sku, p.name AS product, p.unit, p.reorder_point, p.reorder_qty, p.unit_cost::float8 AS unit_cost, s.name AS supplier,
              coalesce((SELECT sum(m.qty) FROM stock_movements m
                         WHERE m.org_id = p.org_id AND m.product_id = p.product_id AND ($3::bigint IS NULL OR m.location_id = $3)), 0)::int AS on_hand,
              coalesce((SELECT sum(l.qty_ordered - l.qty_received) FROM po_lines l JOIN purchase_orders po ON po.org_id = l.org_id AND po.po_id = l.po_id
                         WHERE l.org_id = p.org_id AND l.product_id = p.product_id AND po.status IN ('pending_approval', 'approved', 'sent')), 0)::int AS on_order
         FROM products p LEFT JOIN suppliers s ON s.org_id = p.org_id AND s.supplier_id = p.supplier_id
        WHERE p.org_id = $1 AND p.active
          AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
          AND ($4::bigint IS NULL OR p.supplier_id = $4)
     ), rated AS (
       SELECT *, CASE WHEN on_hand <= 0 THEN 'out' WHEN on_hand <= reorder_point THEN 'low' ELSE 'ok' END AS status FROM levels
     )
     SELECT *, count(*) OVER ()::int AS total FROM rated
      WHERE ($5::text IS NULL OR ($5 = 'low_or_out' AND status IN ('low', 'out')) OR status = $5)
      ORDER BY CASE status WHEN 'out' THEN 0 WHEN 'low' THEN 1 ELSE 2 END, product
      LIMIT $6 OFFSET $7`,
    [input.orgId, input.search?.trim() || null, location?.location_id ?? null, supplier?.supplier_id ?? null, input.status ?? null, input.limit, input.offset ?? 0],
  );
  const total = rows[0]?.total ?? 0;
  return {
    location: location?.name ?? "all locations",
    items: rows.map(({ total: _t, ...r }) => r),
    total,
    next_offset: (input.offset ?? 0) + rows.length < total ? (input.offset ?? 0) + rows.length : null,
  };
}

/** One product's stock at each location (for a count or a transfer). */
async function onHandAt(db: Db, orgId: string, productId: string, locationId: string): Promise<number> {
  const { rows } = await db.query<{ qty: number }>(
    "SELECT coalesce(sum(qty), 0)::int AS qty FROM stock_movements WHERE org_id = $1 AND product_id = $2 AND location_id = $3",
    [orgId, productId, locationId],
  );
  return rows[0]!.qty;
}

// ---- Recording stock changes (append-only) ----

export interface StockChange { orgId: string; userId: string; product: string; kind: (typeof MOVEMENT_KINDS)[number]; quantity: number; location?: string; note?: string }

/**
 * sale        quantity sold, taken off stock (refused if there isn't that much)
 * count       the quantity counted on the shelf: records the difference as a 'count' movement
 * adjustment  a signed correction (+ found, − damaged or lost), with a note saying why
 */
export async function recordStockChange(db: Db, change: StockChange) {
  const product = await findProduct(db, change.orgId, change.product);
  if (!product.active) throw new InventoryError(`${product.name} is marked inactive. Reactivate it with update_product first.`);
  const location = await findLocation(db, change.orgId, change.location);
  const before = await onHandAt(db, change.orgId, product.product_id, location.location_id);
  let delta: number;
  if (change.kind === "sale") {
    if (change.quantity <= 0) throw new InventoryError("A sale needs a positive quantity.");
    if (change.quantity > before) throw new InventoryError(`Only ${before} ${product.unit} of ${product.name} on hand at ${location.name}; can't record a sale of ${change.quantity}. Record a count first if the shelf has more.`);
    delta = -change.quantity;
  } else if (change.kind === "count") {
    if (change.quantity < 0) throw new InventoryError("A count can't be negative.");
    delta = change.quantity - before;
    if (delta === 0) return { sku: product.sku, product: product.name, location: location.name, kind: change.kind, change: 0, on_hand: before, recorded: false };
  } else {
    if (change.quantity === 0) throw new InventoryError("An adjustment can't be zero.");
    if (!change.note) throw new InventoryError("Say why in the note (for example 'damaged in transit'): adjustments need a reason.");
    if (before + change.quantity < 0) throw new InventoryError(`Only ${before} ${product.unit} on hand at ${location.name}; an adjustment of ${change.quantity} would make it negative.`);
    delta = change.quantity;
  }
  await db.query(
    "INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, note, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [change.orgId, product.product_id, location.location_id, delta, change.kind, change.note ?? null, change.userId],
  );
  return { sku: product.sku, product: product.name, location: location.name, kind: change.kind, change: delta, on_hand: before + delta, recorded: true };
}

export async function transferStock(db: Db, input: { orgId: string; userId: string; product: string; quantity: number; from: string; to: string; note?: string }) {
  const product = await findProduct(db, input.orgId, input.product);
  const from = await findLocation(db, input.orgId, input.from);
  const to = await findLocation(db, input.orgId, input.to);
  if (from.location_id === to.location_id) throw new InventoryError("Pick two different locations.");
  const available = await onHandAt(db, input.orgId, product.product_id, from.location_id);
  if (input.quantity > available) throw new InventoryError(`Only ${available} ${product.unit} of ${product.name} at ${from.name}.`);
  const note = input.note ?? `Transfer ${from.name} → ${to.name}`;
  await db.query(
    `INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, note, created_by)
     VALUES ($1, $2, $3, $4, 'transfer', $6, $7), ($1, $2, $5, $8, 'transfer', $6, $7)`,
    [input.orgId, product.product_id, from.location_id, -input.quantity, to.location_id, note, input.userId, input.quantity],
  );
  return { sku: product.sku, product: product.name, quantity: input.quantity, from: from.name, to: to.name, from_on_hand: available - input.quantity };
}

export async function recentMovements(db: Db, input: { orgId: string; product?: string; days: number; limit: number }) {
  const product = input.product ? await findProduct(db, input.orgId, input.product) : null;
  const { rows } = await db.query<{ at: string; sku: string; product: string; location: string; kind: string; qty: number; po_number: number | null; note: string | null }>(
    `SELECT to_char(m.created_at, 'YYYY-MM-DD HH24:MI') AS at, p.sku, p.name AS product, l.name AS location, m.kind, m.qty, po.po_number, m.note
       FROM stock_movements m
       JOIN products p  ON p.org_id = m.org_id AND p.product_id = m.product_id
       JOIN locations l ON l.org_id = m.org_id AND l.location_id = m.location_id
       LEFT JOIN purchase_orders po ON po.org_id = m.org_id AND po.po_id = m.po_id
      WHERE m.org_id = $1 AND ($2::bigint IS NULL OR m.product_id = $2) AND m.created_at >= now() - make_interval(days => $3)
      ORDER BY m.created_at DESC, m.movement_id DESC LIMIT $4`,
    [input.orgId, product?.product_id ?? null, input.days, input.limit],
  );
  return rows.map((r) => ({ ...r, po: r.po_number ? `PO-${r.po_number}` : null }));
}

// ---- Products and suppliers ----

export interface NewProduct { orgId: string; sku: string; name: string; unit: (typeof UNITS)[number]; unit_cost: number; reorder_point: number; reorder_qty: number; supplier?: string }

export async function addProduct(db: Db, input: NewProduct) {
  const supplier = input.supplier ? await findSupplier(db, input.orgId, input.supplier) : null;
  const clash = await db.query("SELECT 1 FROM products WHERE org_id = $1 AND (sku = upper($2) OR lower(name) = lower($3))", [input.orgId, input.sku, input.name]);
  if (clash.rows.length) throw new InventoryError(`A product with SKU ${input.sku.toUpperCase()} or the name '${input.name}' already exists. Use update_product to change it.`);
  await db.query(
    "INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id) VALUES ($1, upper($2), $3, $4, $5, $6, $7, $8)",
    [input.orgId, input.sku, input.name.trim(), input.unit, input.unit_cost, input.reorder_point, input.reorder_qty, supplier?.supplier_id ?? null],
  );
  return { sku: input.sku.toUpperCase(), name: input.name.trim(), unit: input.unit, unit_cost: input.unit_cost, reorder_point: input.reorder_point, reorder_qty: input.reorder_qty, supplier: supplier?.name ?? null };
}

export async function updateProduct(db: Db, orgId: string, ref: string, changes: { unit_cost?: number; reorder_point?: number; reorder_qty?: number; supplier?: string; active?: boolean }) {
  const product = await findProduct(db, orgId, ref);
  const supplier = changes.supplier ? await findSupplier(db, orgId, changes.supplier) : null;
  const { rows } = await db.query<{ sku: string; name: string; unit_cost: number; reorder_point: number; reorder_qty: number; active: boolean }>(
    `UPDATE products SET unit_cost = coalesce($3, unit_cost), reorder_point = coalesce($4, reorder_point), reorder_qty = coalesce($5, reorder_qty),
            supplier_id = coalesce($6, supplier_id), active = coalesce($7, active)
      WHERE org_id = $1 AND product_id = $2
      RETURNING sku, name, unit_cost::float8 AS unit_cost, reorder_point, reorder_qty, active`,
    [orgId, product.product_id, changes.unit_cost ?? null, changes.reorder_point ?? null, changes.reorder_qty ?? null, supplier?.supplier_id ?? null, changes.active ?? null],
  );
  return { ...rows[0]!, supplier: supplier?.name ?? undefined };
}

export async function listSuppliers(db: Db, orgId: string) {
  const { rows } = await db.query<{ name: string; email: string | null; phone: string | null; lead_time_days: number; terms: string | null; products: number; open_orders: number }>(
    `SELECT s.name, s.email, s.phone, s.lead_time_days, s.terms,
            (SELECT count(*) FROM products p WHERE p.org_id = s.org_id AND p.supplier_id = s.supplier_id AND p.active)::int AS products,
            (SELECT count(*) FROM purchase_orders po WHERE po.org_id = s.org_id AND po.supplier_id = s.supplier_id AND po.status IN ('pending_approval', 'approved', 'sent'))::int AS open_orders
       FROM suppliers s WHERE s.org_id = $1 ORDER BY s.name`,
    [orgId],
  );
  return rows;
}

export async function addSupplier(db: Db, input: { orgId: string; name: string; email?: string; phone?: string; lead_time_days: number; terms?: string }) {
  const clash = await db.query("SELECT 1 FROM suppliers WHERE org_id = $1 AND lower(name) = lower($2)", [input.orgId, input.name]);
  if (clash.rows.length) throw new InventoryError(`A supplier called '${input.name}' already exists.`);
  await db.query(
    "INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, terms) VALUES ($1, $2, $3, $4, $5, $6)",
    [input.orgId, input.name.trim(), input.email ?? null, input.phone ?? null, input.lead_time_days, input.terms ?? null],
  );
  return { name: input.name.trim(), email: input.email ?? null, phone: input.phone ?? null, lead_time_days: input.lead_time_days, terms: input.terms ?? null };
}

// ---- The reorder suggestion (the reorder form) ----

/**
 * Products at or below their reorder point, with a suggested quantity: the product's reorder
 * quantity, less what's already on order (so an order isn't placed twice), at least enough to
 * get back above the reorder point. Grouped by usual supplier, since one PO goes to one supplier.
 */
export async function reorderSuggestions(db: Db, orgId: string, supplier?: string) {
  const levels = await stockLevels(db, { orgId, status: "low_or_out", supplier, limit: 100 });
  const lines = levels.items
    .map((item) => {
      const target = Math.max(item.reorder_qty, item.reorder_point + 1 - item.on_hand);
      return { sku: item.sku, product: item.product, unit: item.unit, on_hand: item.on_hand, on_order: item.on_order, reorder_point: item.reorder_point, suggested: Math.max(0, target - item.on_order), unit_cost: item.unit_cost, supplier: item.supplier };
    })
    .filter((line) => line.suggested > 0);
  const suppliers = await listSuppliers(db, orgId);
  return { lines, suppliers: suppliers.map((s) => ({ name: s.name, lead_time_days: s.lead_time_days })), estimated_total: round2(lines.reduce((sum, l) => sum + l.suggested * l.unit_cost, 0)) };
}
