/**
 * Writes db/migrations/0001_staging_flat_sales.sql: the "messy spreadsheet" a Stockroom
 * customer sends us, a year of sales for a demo company, one row per order line.
 *
 * It is generated (with a fixed random seed, so the output never changes) because a
 * year of sales is hundreds of rows. The output file is committed; run this script only
 * to change the sample data. Everything a spreadsheet gets wrong is on purpose:
 *
 * - Every row repeats the customer's name, email and city, and the product's name,
 *   category and price.
 * - Lahore Traders moved shops in June: later rows say Gujranwala, earlier ones Lahore.
 *   That's an UPDATE anomaly: the same fact (where the customer is) stored many times,
 *   and only some copies were changed.
 * - Cooking Oil 5L costs 2650 until July and 2890 after, so the "price" column disagrees
 *   with itself (which is why order lines keep the price paid, in 3NF).
 * - Saffron 1g was bought exactly once. Delete that order and the product vanishes from
 *   the data: a DELETE anomaly.
 * - A few rows cram several products into one cell ("Basmati Rice 5kg; Green Tea 200g"),
 *   which breaks first normal form.
 * - Every column is text, as when a spreadsheet is imported: numbers and dates are
 *   typed properly only when we normalize.
 */
import { writeFileSync } from "node:fs";

// A tiny seeded random number generator (mulberry32), so the data is the same every run.
let seed = 20261128;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));

const customers = [
  { name: "Karachi Foods", email: "orders@karachifoods.example", city: "Karachi" },
  { name: "Lahore Traders", email: "buying@lahoretraders.example", city: "Lahore" },
  { name: "Al-Madina Store", email: "almadina@stores.example", city: "Faisalabad" },
  { name: "Bismillah Mart", email: "bismillah.mart@shops.example", city: "Rawalpindi" },
  { name: "Hyderabad Grocers", email: "info@hydgrocers.example", city: "Hyderabad" },
  { name: "Quetta Wholesale", email: "sales@quettawholesale.example", city: "Quetta" },
  { name: "Peshawar Cash & Carry", email: "pcc@cashcarry.example", city: "Peshawar" },
  { name: "Multan General Store", email: "multan.general@shops.example", city: "Multan" },
  { name: "Sialkot Super Store", email: "orders@sialkotsuper.example", city: "Sialkot" },
  { name: "Islamabad Fresh Mart", email: "freshmart@isb.example", city: "Islamabad" },
] as const;

const products = [
  { name: "Basmati Rice 5kg", category: "Rice", price: 1450 },
  { name: "Sella Rice 5kg", category: "Rice", price: 1250 },
  { name: "Cooking Oil 5L", category: "Cooking Oil", price: 2650 },
  { name: "Banaspati Ghee 1kg", category: "Cooking Oil", price: 560 },
  { name: "Black Tea 950g", category: "Tea", price: 1650 },
  { name: "Green Tea 200g", category: "Tea", price: 520 },
  { name: "Chakki Atta 10kg", category: "Flour", price: 1180 },
  { name: "Fine Atta 20kg", category: "Flour", price: 2290 },
  { name: "Sugar 5kg", category: "Sugar & Salt", price: 760 },
  { name: "Iodized Salt 800g", category: "Sugar & Salt", price: 70 },
  { name: "Red Chilli Powder 200g", category: "Spices", price: 330 },
  { name: "Garam Masala 100g", category: "Spices", price: 290 },
  { name: "Daal Chana 1kg", category: "Pulses", price: 380 },
  { name: "Daal Masoor 1kg", category: "Pulses", price: 420 },
] as const;

/** The price on a given day: cooking oil went up on 1 July 2026. */
function priceOn(product: (typeof products)[number], date: string): number {
  return product.name === "Cooking Oil 5L" && date >= "2026-07-01" ? 2890 : product.price;
}

type Row = { ref: string; date: string; customer: (typeof customers)[number]; city: string; product: string; category: string; price: string; qty: string };
const rows: Row[] = [];

let ref = 1001;
const start = Date.UTC(2025, 11, 1); // 1 December 2025
for (let day = 0; day < 361; day += between(1, 3)) {
  const date = new Date(start + day * 86_400_000).toISOString().slice(0, 10);
  const customer = pick(customers);
  // The update anomaly: Lahore Traders' later rows say Gujranwala.
  const city = customer.name === "Lahore Traders" && date >= "2026-06-01" ? "Gujranwala" : customer.city;
  const orderRef = `SO-${ref++}`;
  const lineCount = between(1, 3);
  const chosen = new Set<(typeof products)[number]>();
  while (chosen.size < lineCount) chosen.add(pick(products));

  const lines = [...chosen].map((p) => ({ p, qty: between(2, 40) }));
  // About one order in twelve arrives with all its products crammed into one cell (breaks 1NF).
  if (lines.length > 1 && random() < 0.08) {
    rows.push({
      ref: orderRef, date, customer, city,
      product: lines.map((l) => l.p.name).join("; "),
      category: lines.map((l) => l.p.category).join("; "),
      price: lines.map((l) => String(priceOn(l.p, date))).join("; "),
      qty: lines.map((l) => String(l.qty)).join("; "),
    });
  } else {
    for (const { p, qty } of lines) {
      rows.push({ ref: orderRef, date, customer, city, product: p.name, category: p.category, price: String(priceOn(p, date)), qty: String(qty) });
    }
  }
}
// The delete anomaly: the only Saffron sale there will ever be.
rows.push({
  ref: `SO-${ref++}`, date: "2026-03-14", customer: customers[0], city: customers[0].city,
  product: "Saffron 1g", category: "Spices", price: "950", qty: "3",
});

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
const values = rows
  .map((r) => `  ('demo', ${q(r.ref)}, ${q(r.date)}, ${q(r.customer.name)}, ${q(r.customer.email)}, ${q(r.city)}, ${q(r.product)}, ${q(r.category)}, ${q(r.price)}, ${q(r.qty)})`)
  .join(",\n");

const sql = `-- 0001: the messy spreadsheet, loaded as it arrived.
-- Generated by scripts/generate-flat-sales.ts (fixed seed). ${rows.length} rows, one per order line.
-- Every column is text, as a spreadsheet import gives us: types come with normalization.
-- The demo company's id is 'demo'; npm run db:seed copies the data into a real company.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id         bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,  -- the spreadsheet's row number
  org_id         text NOT NULL,   -- which company sent us this spreadsheet
  order_ref      text,            -- "SO-1001": repeats on every line of the same order
  order_date     text,
  customer_name  text,
  customer_email text,
  customer_city  text,
  product        text,            -- sometimes several products in one cell, separated by "; "
  category       text,
  unit_price     text,
  quantity       text
);

INSERT INTO staging.flat_sales (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product, category, unit_price, quantity) VALUES
${values};
`;

writeFileSync(new URL("../db/migrations/0001_staging_flat_sales.sql", import.meta.url), sql);
console.log(`Wrote ${rows.length} rows to db/migrations/0001_staging_flat_sales.sql`);
