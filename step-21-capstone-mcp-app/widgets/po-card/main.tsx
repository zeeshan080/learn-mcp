/**
 * PurchaseOrderCard: shown by get_purchase_order. The order's status, lines (ordered and
 * received), total and its timeline: created, reminders, approval, sent, deliveries. "Refresh"
 * calls get_purchase_order again. Approving stays in the chat (approve_purchase_order asks the
 * manager to confirm), so a click in a widget can never commit money by itself.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Card, DataTable, StatusPill, formatValue } from "../shared/components";
import { callTool, useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Po {
  po_number: string; status: string; supplier: string; note: string | null; expected_on: string | null; overdue: boolean; status_reason: string | null; created_at: string;
  lines: { line_no: number; sku: string; product: string; unit: string; qty_ordered: number; qty_received: number; unit_cost: number; line_total: number }[];
  total: number;
  timeline: { at: string; kind: string; detail: string | null; by_system: boolean }[];
  can_decide: boolean;
}

const STATUS: Record<string, string> = { pending_approval: "waiting", approved: "busy", sent: "busy", received: "done", rejected: "failed", cancelled: "cancelled", expired: "expired" };
const KIND: Record<string, string> = { created: "Created", approval_reminder: "Reminder", approved: "Approved", rejected: "Rejected", sent: "Sent", delivery_reminder: "Delivery reminder", received: "Received", cancelled: "Cancelled", expired: "Expired" };

function PurchaseOrderCard() {
  const { app, data, input, error, setData } = useTool<Po>("PurchaseOrderCard");
  const [busy, setBusy] = useState(false);
  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Loading the purchase order…</div>;
  const refresh = async () => {
    if (!app) return;
    setBusy(true);
    try {
      setData(await callTool<Po>(app, "get_purchase_order", input));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      title={`${data.po_number} · ${data.supplier}`}
      subtitle={<><StatusPill status={STATUS[data.status] ?? "busy"} label={data.status.replace("_", " ")} />{data.overdue ? <> <StatusPill status="failed" label="overdue" /></> : null}{data.expected_on ? ` · expected ${data.expected_on}` : ""} · created {data.created_at}</>}
      actions={<button onClick={() => void refresh()} disabled={busy}>{busy ? "…" : "Refresh"}</button>}
    >
      {data.note ? <p className="muted">Note: {data.note}</p> : null}
      {data.status_reason ? <p className="muted">{data.status_reason}</p> : null}
      <DataTable
        columns={[{ key: "product", label: "Product", format: "text" }, { key: "qty_ordered", label: "Ordered", format: "number" }, { key: "qty_received", label: "Received", format: "number" }, { key: "unit_cost", label: "Unit cost", format: "money" }, { key: "line_total", label: "Total", format: "money" }]}
        rows={data.lines as unknown as Record<string, unknown>[]}
      />
      <p style={{ textAlign: "right", fontWeight: 650 }}>Total {formatValue(data.total, "money")}</p>
      {data.can_decide ? <p className="muted">You can approve or reject it: ask in the chat ("approve {data.po_number}").</p> : null}
      <h3>Timeline</h3>
      <ul className="timeline">
        {data.timeline.map((e, i) => (
          <li key={i} className={e.by_system ? "system" : ""}><strong>{KIND[e.kind] ?? e.kind}</strong> <span className="muted">{e.at}</span>{e.detail ? <div>{e.detail}</div> : null}</li>
        ))}
      </ul>
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<PurchaseOrderCard />);
