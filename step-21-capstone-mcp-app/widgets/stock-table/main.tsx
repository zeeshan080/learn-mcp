/**
 * StockTable: shown by get_stock_levels. Products with on hand, on order, reorder point and a
 * status, worst first; "More" fetches the next page by calling get_stock_levels again (same
 * filters), through the host and with the user's own sign-in.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Card, formatValue } from "../shared/components";
import { callTool, useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Item { sku: string; product: string; unit: string; on_hand: number; on_order: number; reorder_point: number; status: "ok" | "low" | "out"; supplier: string | null }
interface Page { location: string; items: Item[]; total: number; next_offset: number | null }

const LABEL = { ok: "OK", low: "Low", out: "Out" } as const;

function StockTable() {
  const { app, data, input, error } = useTool<Page>("StockTable");
  const [extra, setExtra] = useState<Item[]>([]);
  const [next, setNext] = useState<number | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Loading stock…</div>;

  const items = [...data.items, ...extra];
  const nextOffset = next === undefined ? data.next_offset : next;
  const more = async () => {
    if (!app || nextOffset === null) return;
    setBusy(true);
    setProblem(null);
    try {
      const page = await callTool<Page>(app, "get_stock_levels", { ...input, offset: nextOffset });
      setExtra((e) => [...e, ...page.items]);
      setNext(page.next_offset);
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const filters = Object.entries(input).filter(([k, v]) => !["limit", "offset"].includes(k) && v !== undefined);
  return (
    <Card title="Stock levels" subtitle={`${data.total} product(s) · ${data.location}${filters.length ? ` · ${filters.map(([k, v]) => `${k}: ${String(v)}`).join(", ")}` : ""}`}>
      {items.length === 0 ? (
        <p className="muted">No products match.</p>
      ) : (
        <table>
          <thead>
            <tr><th>Product</th><th className="num">On hand</th><th className="num">On order</th><th className="num">Reorder at</th><th>Status</th></tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.sku}>
                <td>{i.product}<div className="muted" style={{ fontSize: 12 }}>{i.sku}{i.supplier ? ` · ${i.supplier}` : ""}</div></td>
                <td className="num">{formatValue(i.on_hand, "number")} <span className="muted">{i.unit}</span></td>
                <td className="num">{i.on_order ? formatValue(i.on_order, "number") : "–"}</td>
                <td className="num">{formatValue(i.reorder_point, "number")}</td>
                <td className={`status-${i.status}`}>{LABEL[i.status]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {nextOffset !== null && <div className="row"><button onClick={() => void more()} disabled={busy}>{busy ? "Loading…" : "More"}</button></div>}
      {problem && <div className="error">{problem}</div>}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<StockTable />);
