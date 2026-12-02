/**
 * OrderForm: shown by open_order_form (built from the shared Card and Field blocks, step 19), which hands it this company's customers and
 * products. The person picks a customer and products, and "Create order" calls create_order
 * from inside the widget: the server validates it, saves it in one transaction for the
 * signed-in company, and the widget shows the new order number.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Card, Field, formatValue } from "../shared/components";
import { callTool, useTool } from "../shared/useTool";

const money = (n: number) => formatValue(n, "money");
import "../shared/styles.css";

interface FormData { customers: string[]; products: { name: string; list_price: number }[]; customer?: string | null }
interface Line { product: string; quantity: number }
interface Created { order_ref: string; customer: string; total: number }

function OrderForm() {
  const { app, data, error } = useTool<FormData>("OrderForm");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Loading the order form…</div>;

  const chosenCustomer = customer || data.customer || "";
  const price = (name: string) => data.products.find((p) => p.name === name)?.list_price ?? 0;
  const total = lines.reduce((sum, l) => sum + price(l.product) * l.quantity, 0);
  const update = (i: number, change: Partial<Line>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...change } : l)));
  const ready = chosenCustomer && lines.every((l) => l.product && l.quantity >= 1);

  const submit = async () => {
    if (!app || !ready) return;
    setBusy(true);
    setProblem(null);
    try {
      setCreated(await callTool<Created>(app, "create_order", { customer: chosenCustomer, items: lines }));
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (created) {
    return (
      <Card title="Order created">
        <p className="success">{created.order_ref} for {created.customer}: {money(created.total)}</p>
        <button onClick={() => { setCreated(null); setLines([{ product: "", quantity: 1 }]); }}>New order</button>
      </Card>
    );
  }

  return (
    <Card title="New order" subtitle="Prices are today's list prices.">
      <Field label="Customer" htmlFor="customer">
        <select id="customer" value={chosenCustomer} onChange={(e) => setCustomer(e.target.value)}>
          <option value="">Choose a customer…</option>
          {data.customers.map((c) => <option key={c}>{c}</option>)}
        </select>
      </Field>
      {lines.map((line, i) => (
        <div className="row" key={i}>
          <select aria-label={`Product ${i + 1}`} value={line.product} onChange={(e) => update(i, { product: e.target.value })}>
            <option value="">Choose a product…</option>
            {data.products.map((p) => <option key={p.name} value={p.name}>{p.name} ({money(p.list_price)})</option>)}
          </select>
          <input aria-label={`Quantity ${i + 1}`} type="number" min={1} max={10000} value={line.quantity} onChange={(e) => update(i, { quantity: Math.max(1, Math.floor(Number(e.target.value) || 1)) })} style={{ width: 80 }} />
          {lines.length > 1 && <button onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} aria-label={`Remove product ${i + 1}`}>✕</button>}
        </div>
      ))}
      <div className="row">
        <button onClick={() => setLines((ls) => [...ls, { product: "", quantity: 1 }])} disabled={lines.length >= 20}>+ Add product</button>
        <span className="muted">Total: {money(total)}</span>
      </div>
      <div className="row">
        <button className="primary" onClick={submit} disabled={!ready || busy}>{busy ? "Creating…" : "Create order"}</button>
      </div>
      {problem && <div className="error">{problem}</div>}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
