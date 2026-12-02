/**
 * OrdersTable: shown by list_orders, built from the shared Card and DataTable blocks (step 19).
 * Displays the page of orders the tool returned, and fetches the next page itself by calling
 * list_orders again (same filters, plus the cursor), through the host and with the user's own
 * sign-in.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Card, DataTable, type Column } from "../shared/components";
import { callTool, useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Order { order_ref: string; date: string; customer: string; lines: number; total: number }
interface Page { orders: Order[]; next_cursor: string | null }

const COLUMNS: Column[] = [
  { key: "order_ref", label: "Order", format: "text" },
  { key: "date", label: "Date", format: "text" },
  { key: "customer", label: "Customer", format: "text" },
  { key: "lines", label: "Lines", format: "number" },
  { key: "total", label: "Total", format: "money" },
];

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
  const subtitle = `Page ${pages}, newest first${filters.length ? ` · ${filters.map(([k, v]) => `${k}: ${String(v)}`).join(", ")}` : ""}`;
  return (
    <Card title="Orders" subtitle={subtitle}>
      <DataTable columns={COLUMNS} rows={data.orders as unknown as Record<string, unknown>[]} empty="No orders match." />
      <div className="row">
        <button onClick={nextPage} disabled={!data.next_cursor || busy}>{busy ? "Loading…" : data.next_cursor ? "Next page" : "Last page"}</button>
      </div>
      {problem && <div className="error">{problem}</div>}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
