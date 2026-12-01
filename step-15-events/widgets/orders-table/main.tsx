/**
 * OrdersTable: shown by list_orders. Displays the page of orders the tool returned, and
 * fetches the next page itself by calling list_orders again (same filters, plus the
 * cursor), through the host and with the user's own sign-in.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { callTool, money, useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Order { order_ref: string; date: string; customer: string; lines: number; total: number }
interface Page { orders: Order[]; next_cursor: string | null }

function OrdersTable() {
  const { app, data, input, error, setData } = useTool<Page>("OrdersTable");
  const [pages, setPages] = useState(1);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Loading orders…</div>;

  const nextPage = async () => {
    if (!app || !data.next_cursor) return;
    setBusy(true);
    setProblem(null);
    try {
      const { cursor: _old, ...filters } = input;
      setData(await callTool<Page>(app, "list_orders", { ...filters, cursor: data.next_cursor }));
      setPages((p) => p + 1);
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const filters = Object.entries(input).filter(([k, v]) => k !== "cursor" && k !== "limit" && v !== undefined);
  return (
    <div className="card">
      <h2>Orders</h2>
      <p className="sub">
        Page {pages}, newest first{filters.length ? ` · ${filters.map(([k, v]) => `${k}: ${String(v)}`).join(", ")}` : ""}
      </p>
      {data.orders.length === 0 ? (
        <p className="muted">No orders match.</p>
      ) : (
        <table>
          <thead>
            <tr><th>Order</th><th>Date</th><th>Customer</th><th className="num">Lines</th><th className="num">Total</th></tr>
          </thead>
          <tbody>
            {data.orders.map((o) => (
              <tr key={o.order_ref}>
                <td>{o.order_ref}</td><td>{o.date}</td><td>{o.customer}</td>
                <td className="num">{o.lines}</td><td className="num">{money(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="row">
        <button onClick={nextPage} disabled={!data.next_cursor || busy}>{busy ? "Loading…" : data.next_cursor ? "Next page" : "Last page"}</button>
      </div>
      {problem && <div className="error">{problem}</div>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
