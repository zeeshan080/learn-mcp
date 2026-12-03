/**
 * ReorderForm: shown by open_reorder_form. Everything at or below its reorder point, grouped by
 * usual supplier, with a suggested quantity the person can change (or set to 0 to skip). Each
 * supplier's "Create purchase order" calls create_purchase_order from inside the widget, an
 * ordinary tool call checked by the server for the user's company and role; the new PO waits
 * for a manager's approval.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Card, formatValue } from "../shared/components";
import { callTool, useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Line { sku: string; product: string; unit: string; on_hand: number; on_order: number; reorder_point: number; suggested: number; unit_cost: number; supplier: string | null }
interface Form { lines: Line[]; suppliers: { name: string; lead_time_days: number }[]; estimated_total: number }
interface Created { po_number: string; total: number }

function ReorderForm() {
  const { app, data, error } = useTool<Form>("ReorderForm");
  const [qty, setQty] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [created, setCreated] = useState<Record<string, Created>>({});
  const [problem, setProblem] = useState<string | null>(null);
  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Checking what's low…</div>;
  if (!data.lines.length) return <Card title="Reorder" subtitle="Nothing is at or below its reorder point."><p className="success">All stocked up.</p></Card>;

  const groups = new Map<string, Line[]>();
  for (const line of data.lines) groups.set(line.supplier ?? "", [...(groups.get(line.supplier ?? "") ?? []), line]);
  const amount = (l: Line) => qty[l.sku] ?? l.suggested;

  const create = async (supplier: string, lines: Line[]) => {
    if (!app) return;
    const items = lines.filter((l) => amount(l) > 0).map((l) => ({ product: l.sku, quantity: amount(l) }));
    if (!items.length) return setProblem("Set a quantity above 0 for at least one product.");
    setBusy(supplier);
    setProblem(null);
    try {
      const po = await callTool<Created>(app, "create_purchase_order", { supplier, items });
      setCreated((c) => ({ ...c, [supplier]: po }));
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card title="Reorder" subtitle={`${data.lines.length} product(s) low or out · about ${formatValue(data.estimated_total, "money")} at suggested quantities`}>
      {[...groups].map(([supplier, lines]) => {
        const lead = data.suppliers.find((s) => s.name === supplier)?.lead_time_days;
        const total = lines.reduce((s, l) => s + amount(l) * l.unit_cost, 0);
        return (
          <div className="group" key={supplier || "none"}>
            <h3>{supplier || "No usual supplier"}{lead !== undefined ? <span className="muted"> · {lead} day(s) lead time</span> : null}</h3>
            <table>
              <thead><tr><th>Product</th><th className="num">On hand</th><th className="num">On order</th><th className="num">Order</th></tr></thead>
              <tbody>
                {lines.map((l) => (
                  <tr key={l.sku}>
                    <td>{l.product}<div className="muted" style={{ fontSize: 12 }}>{l.sku} · reorder at {l.reorder_point}</div></td>
                    <td className="num">{l.on_hand}</td>
                    <td className="num">{l.on_order || "–"}</td>
                    <td className="num">
                      <input className="qty" type="number" min={0} max={100000} aria-label={`Quantity of ${l.product}`} value={amount(l)} disabled={!!created[supplier]}
                        onChange={(e) => setQty((q) => ({ ...q, [l.sku]: Math.max(0, Math.floor(Number(e.target.value) || 0)) }))} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row">
              {created[supplier] ? (
                <span className="success">{created[supplier]!.po_number} created ({formatValue(created[supplier]!.total, "money")}), waiting for a manager's approval.</span>
              ) : supplier ? (
                <button className="primary" disabled={busy !== null} onClick={() => void create(supplier, lines)}>{busy === supplier ? "Creating…" : `Create purchase order (${formatValue(total, "money")})`}</button>
              ) : (
                <span className="muted">Set a usual supplier for these products (update_product) to order them here.</span>
              )}
            </div>
          </div>
        );
      })}
      {problem && <div className="error">{problem}</div>}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderForm />);
