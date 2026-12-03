/**
 * Sample data for Stockroom Inventory. `npm run db:seed -- --org <orgId> --profile grocery|hardware`
 * (or db:seed:staging / db:seed:production with the matching .env file).
 *
 * Two deliberately different businesses, so a leak between companies would be obvious:
 *   grocery   a food distributor: rice, oil, flour, sugar, tea, spices
 *   hardware  a hardware shop: screws, paint, pipes, cement, tools
 * Each gets two locations, three suppliers, a dozen products, opening stock, 60 days of sales
 * and receipts (the same numbers every run, from a seeded generator), some products low or out,
 * and two purchase orders: one received, one sent and now overdue.
 *
 * Runs as the database OWNER (migrations and seeding only), replacing that company's rows.
 */
import pg from "pg";
import { ownerDatabaseUrl } from "./env.ts";

type Profile = "grocery" | "hardware";
/** `end` is the on-hand set by the last stock count (yesterday), so each product's final status is chosen on purpose. */
interface ProductSeed { sku: string; name: string; unit: string; cost: number; reorderPoint: number; reorderQty: number; supplier: number; opening: number; dailySales: number; end: number }

const DATA: Record<Profile, { locations: string[]; suppliers: { name: string; email: string; phone: string; lead: number; terms: string }[]; products: ProductSeed[] }> = {
  grocery: {
    locations: ["Main store", "Warehouse"],
    suppliers: [
      { name: "Punjab Rice Mills", email: "orders@punjabrice.example", phone: "+92 42 3500 1000", lead: 5, terms: "30 days; free delivery over 100,000" },
      { name: "Indus Oils", email: "sales@indusoils.example", phone: "+92 21 3200 2000", lead: 3, terms: "Cash on delivery" },
      { name: "Spice Route Traders", email: "hello@spiceroute.example", phone: "+92 21 3400 3000", lead: 7, terms: "15 days" },
    ],
    products: [
      { sku: "RICE-5KG", name: "Basmati Rice 5kg", unit: "pack", cost: 1400, reorderPoint: 40, reorderQty: 120, supplier: 0, opening: 160, dailySales: 4, end: 95 },
      { sku: "SELLA-5KG", name: "Sella Rice 5kg", unit: "pack", cost: 1150, reorderPoint: 30, reorderQty: 100, supplier: 0, opening: 70, dailySales: 2, end: 22 },
      { sku: "ATTA-20KG", name: "Fine Atta 20kg", unit: "pack", cost: 2600, reorderPoint: 25, reorderQty: 80, supplier: 0, opening: 40, dailySales: 2, end: 0 },
      { sku: "OIL-5L", name: "Cooking Oil 5L", unit: "pcs", cost: 2890, reorderPoint: 30, reorderQty: 90, supplier: 1, opening: 150, dailySales: 5, end: 64 },
      { sku: "GHEE-1KG", name: "Banaspati Ghee 1kg", unit: "pcs", cost: 560, reorderPoint: 40, reorderQty: 120, supplier: 1, opening: 60, dailySales: 2, end: 31 },
      { sku: "SUGAR-5KG", name: "Sugar 5kg", unit: "pack", cost: 750, reorderPoint: 50, reorderQty: 150, supplier: 0, opening: 120, dailySales: 3, end: 140 },
      { sku: "TEA-950G", name: "Black Tea 950g", unit: "pcs", cost: 1650, reorderPoint: 20, reorderQty: 60, supplier: 2, opening: 45, dailySales: 1, end: 18 },
      { sku: "MASALA-100G", name: "Garam Masala 100g", unit: "pcs", cost: 180, reorderPoint: 60, reorderQty: 200, supplier: 2, opening: 50, dailySales: 2, end: 120 },
      { sku: "CHILLI-200G", name: "Red Chilli Powder 200g", unit: "pcs", cost: 240, reorderPoint: 50, reorderQty: 150, supplier: 2, opening: 140, dailySales: 2, end: 85 },
      { sku: "SALT-800G", name: "Iodised Salt 800g", unit: "pcs", cost: 70, reorderPoint: 80, reorderQty: 300, supplier: 2, opening: 60, dailySales: 2, end: 45 },
      { sku: "DAAL-1KG", name: "Daal Chana 1kg", unit: "pack", cost: 390, reorderPoint: 40, reorderQty: 120, supplier: 0, opening: 100, dailySales: 2, end: 70 },
      { sku: "SAFFRON-1G", name: "Saffron 1g", unit: "pcs", cost: 850, reorderPoint: 10, reorderQty: 30, supplier: 2, opening: 12, dailySales: 0, end: 6 },
    ],
  },
  hardware: {
    locations: ["Shop floor", "Back store"],
    suppliers: [
      { name: "Lahore Fasteners", email: "trade@lahorefasteners.example", phone: "+92 42 3600 4000", lead: 4, terms: "Net 30" },
      { name: "Colourcraft Paints", email: "dealers@colourcraft.example", phone: "+92 42 3700 5000", lead: 6, terms: "2% discount if paid in 10 days" },
      { name: "Pipeline Supplies", email: "orders@pipelinesupplies.example", phone: "+92 51 2800 6000", lead: 10, terms: "Advance payment for orders under 20,000" },
    ],
    products: [
      { sku: "SCR-4X40", name: "Wood Screws 4x40mm (box of 200)", unit: "box", cost: 650, reorderPoint: 15, reorderQty: 50, supplier: 0, opening: 60, dailySales: 1, end: 40 },
      { sku: "BOLT-M10", name: "Hex Bolts M10 (pack of 25)", unit: "pack", cost: 900, reorderPoint: 10, reorderQty: 40, supplier: 0, opening: 14, dailySales: 0, end: 6 },
      { sku: "NAIL-3IN", name: "Steel Nails 3 inch 1kg", unit: "kg", cost: 420, reorderPoint: 20, reorderQty: 60, supplier: 0, opening: 80, dailySales: 1, end: 55 },
      { sku: "PAINT-WHT-4L", name: "Emulsion Paint White 4L", unit: "pcs", cost: 3200, reorderPoint: 12, reorderQty: 40, supplier: 1, opening: 35, dailySales: 1, end: 9 },
      { sku: "PAINT-ENM-1L", name: "Enamel Paint Black 1L", unit: "pcs", cost: 1100, reorderPoint: 10, reorderQty: 30, supplier: 1, opening: 8, dailySales: 0, end: 0 },
      { sku: "BRUSH-4IN", name: "Paint Brush 4 inch", unit: "pcs", cost: 350, reorderPoint: 20, reorderQty: 60, supplier: 1, opening: 45, dailySales: 1, end: 38 },
      { sku: "PVC-1IN-10FT", name: "PVC Pipe 1 inch 10ft", unit: "pcs", cost: 780, reorderPoint: 25, reorderQty: 80, supplier: 2, opening: 70, dailySales: 2, end: 60 },
      { sku: "ELBOW-1IN", name: "PVC Elbow 1 inch", unit: "pcs", cost: 60, reorderPoint: 60, reorderQty: 200, supplier: 2, opening: 50, dailySales: 2, end: 48 },
      { sku: "TAPE-PTFE", name: "PTFE Thread Tape", unit: "pcs", cost: 45, reorderPoint: 40, reorderQty: 150, supplier: 2, opening: 120, dailySales: 2, end: 110 },
      { sku: "CEMENT-50KG", name: "Cement 50kg Bag", unit: "pcs", cost: 1350, reorderPoint: 30, reorderQty: 100, supplier: 2, opening: 90, dailySales: 3, end: 75 },
      { sku: "HAMMER-16OZ", name: "Claw Hammer 16oz", unit: "pcs", cost: 1450, reorderPoint: 5, reorderQty: 15, supplier: 0, opening: 9, dailySales: 0, end: 4 },
      { sku: "TAPE-5M", name: "Measuring Tape 5m", unit: "pcs", cost: 520, reorderPoint: 10, reorderQty: 30, supplier: 0, opening: 25, dailySales: 0, end: 18 },
    ],
  },
};

/** A small seeded random generator (mulberry32), so the sample data is the same every run. */
function random(seed: string) {
  let a = [...seed].reduce((h, c) => (Math.imul(h ^ c.charCodeAt(0), 2654435761) >>> 0), 1779033703);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Removes one company's rows (children first). Owner only: the Worker can't delete. */
export async function clearCompany(client: pg.Client, orgId: string) {
  for (const table of ["stock_movements", "po_events", "po_lines", "purchase_orders", "products", "suppliers", "locations", "company_settings", "audit_log"]) {
    await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgId]);
  }
}

export async function seedCompany(client: pg.Client, orgId: string, profile: Profile, now = new Date()) {
  const data = DATA[profile];
  const rand = random(`${orgId}:${profile}`);
  await clearCompany(client, orgId);
  const locations: string[] = [];
  for (const name of data.locations) locations.push((await client.query<{ id: string }>("INSERT INTO locations (org_id, name) VALUES ($1, $2) RETURNING location_id::text AS id", [orgId, name])).rows[0]!.id);
  const suppliers: string[] = [];
  for (const s of data.suppliers) {
    suppliers.push((await client.query<{ id: string }>(
      "INSERT INTO suppliers (org_id, name, email, phone, lead_time_days, terms) VALUES ($1, $2, $3, $4, $5, $6) RETURNING supplier_id::text AS id",
      [orgId, s.name, s.email, s.phone, s.lead, s.terms],
    )).rows[0]!.id);
  }
  const products: { id: string; seed: ProductSeed }[] = [];
  for (const p of data.products) {
    products.push({ seed: p, id: (await client.query<{ id: string }>(
      "INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING product_id::text AS id",
      [orgId, p.sku, p.name, p.unit, p.cost, p.reorderPoint, p.reorderQty, suppliers[p.supplier]],
    )).rows[0]!.id });
  }
  const at = (daysAgo: number, hour = 10) => new Date(now.getTime() - daysAgo * 86_400_000 + (hour - 12) * 3_600_000).toISOString();

  // Opening count 60 days ago (both locations), then daily sales at the main location, with a
  // delivery whenever stock fell below the reorder point (as a real shop restocks), and
  // yesterday's stock count, which sets each product to its chosen level.
  for (const { id, seed } of products) {
    await client.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, note, created_by, created_at) VALUES ($1, $2, $3, $4, 'count', 'Opening count', 'seed', $5)", [orgId, id, locations[0], seed.opening, at(60, 9)]);
    await client.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, note, created_by, created_at) VALUES ($1, $2, $3, $4, 'count', 'Opening count', 'seed', $5)", [orgId, id, locations[1], Math.ceil(seed.reorderQty / 4), at(60, 9)]);
    let onHand = seed.opening;
    for (let day = 59; day >= 2; day--) {
      if (onHand < seed.reorderPoint && seed.reorderQty > 0) {
        onHand += seed.reorderQty;
        await client.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, note, created_by, created_at) VALUES ($1, $2, $3, $4, 'receipt', $5, 'seed', $6)", [orgId, id, locations[0], seed.reorderQty, `Delivery from ${data.suppliers[seed.supplier]!.name}`, at(day, 9)]);
      }
      const sold = Math.min(onHand, Math.round(seed.dailySales * (0.4 + rand() * 1.4)));
      if (sold > 0) {
        onHand -= sold;
        await client.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, created_by, created_at) VALUES ($1, $2, $3, $4, 'sale', 'seed', $5)", [orgId, id, locations[0], -sold, at(day, 11 + Math.floor(rand() * 7))]);
      }
    }
    if (seed.end !== onHand) {
      await client.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, note, created_by, created_at) VALUES ($1, $2, $3, $4, 'count', 'Monthly stock count', 'seed', $5)", [orgId, id, locations[0], seed.end - onHand, at(1, 18)]);
    }
  }

  // PO-1001: received 3 weeks ago. PO-1002: sent 12 days ago, expected 2 days ago: overdue.
  const po = async (number: number, supplier: number, status: string, createdDaysAgo: number, expectedDaysAgo: number | null, lines: [number, number][]) => {
    const id = (await client.query<{ id: string }>(
      `INSERT INTO purchase_orders (org_id, po_number, supplier_id, status, created_by, decided_by, expected_on, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'seed', 'seed', $5, $6, $6) RETURNING po_id::text AS id`,
      [orgId, number, suppliers[supplier], status, expectedDaysAgo === null ? null : at(expectedDaysAgo).slice(0, 10), at(createdDaysAgo)],
    )).rows[0]!.id;
    let lineNo = 0;
    for (const [productIndex, qty] of lines) {
      const product = products[productIndex]!;
      await client.query(
        "INSERT INTO po_lines (org_id, po_id, line_no, product_id, qty_ordered, unit_cost, qty_received) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [orgId, id, ++lineNo, product.id, qty, product.seed.cost, status === "received" ? qty : 0],
      );
      if (status === "received") {
        await client.query("INSERT INTO stock_movements (org_id, product_id, location_id, qty, kind, po_id, note, created_by, created_at) VALUES ($1, $2, $3, $4, 'receipt', $5, $6, 'seed', $7)", [orgId, product.id, locations[0], qty, id, `Received on PO-${number}`, at(createdDaysAgo - 5)]);
      }
    }
    const events: [string, number, string | null][] = [["created", createdDaysAgo, "Sample order"], ["approved", createdDaysAgo - 0.2, null], ["sent", createdDaysAgo - 0.3, `Marked as sent to ${data.suppliers[supplier]!.name}.`]];
    if (status === "received") events.push(["received", createdDaysAgo - 5, "Everything arrived"]);
    for (const [kind, daysAgo, detail] of events) await client.query("INSERT INTO po_events (org_id, po_id, kind, by_user, detail, at) VALUES ($1, $2, $3, 'seed', $4, $5)", [orgId, id, kind, detail, at(daysAgo)]);
  };
  await po(1001, 0, "received", 21, 16, [[0, 60], [5, 80]]);
  await po(1002, 1, "sent", 12, 2, [[3, 40]]);

  await client.query(
    "INSERT INTO company_settings (org_id, currency, approval_reminder_hours, delivery_grace_days, updated_by) VALUES ($1, 'PKR', 24, 2, 'seed') ON CONFLICT (org_id) DO NOTHING",
    [orgId],
  );
  return { products: products.length, suppliers: suppliers.length, locations: locations.length };
}

// ---- Command line ----
if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (name: string) => process.argv[process.argv.indexOf(`--${name}`) + 1];
  const orgId = process.argv.includes("--org") ? arg("org") : undefined;
  const profile = (process.argv.includes("--profile") ? arg("profile") : "grocery") as Profile;
  if (!orgId || !(profile in DATA)) {
    console.error("Usage: npm run db:seed -- --org <orgId> --profile grocery|hardware");
    process.exit(2);
  }
  const client = new pg.Client({ connectionString: ownerDatabaseUrl() });
  await client.connect();
  try {
    await client.query("BEGIN");
    const counts = await seedCompany(client, orgId, profile);
    await client.query("COMMIT");
    console.log(`Seeded ${orgId} (${profile}): ${counts.products} products, ${counts.suppliers} suppliers, ${counts.locations} locations, 60 days of stock history, PO-1001 (received) and PO-1002 (sent, overdue).`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}
