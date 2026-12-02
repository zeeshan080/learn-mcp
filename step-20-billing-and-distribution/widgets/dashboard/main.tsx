/**
 * Dashboard (step 19): shown by show_sales_dashboard. The MODEL chose which panels to show, in
 * which order, for the user's question; the server filled them with this company's live data
 * (src/dashboard.ts). This widget only draws them, with the shared blocks, in a two-column grid:
 * KPI cards and charts take the full width, tables and activity sit side by side.
 */
import { createRoot } from "react-dom/client";
import { BarChart, Card, DataTable, KpiRow, StatusPill, type Column, type KpiItem } from "../shared/components";
import { useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Range { label: string; from: string; to: string }
type Panel =
  | { kind: "kpis"; items: KpiItem[] }
  | { kind: "chart"; title: string; measure: string; by: string; points: { key: string; value: number }[] }
  | { kind: "table"; title: string; columns: Column[]; rows: Record<string, unknown>[] }
  | {
      kind: "activity";
      draft?: { customer: string | null; items: { product: string; quantity: number }[] } | null;
      imports?: { started_at: string; status: string; rows_done: number; total_rows: number; rows_failed: number }[];
      reports?: { year: number; status: string; step: string; started: string }[];
      events?: { name: string; at: string; summary: string }[];
    };
interface Dashboard { title: string; period: Range; compared_to: Range | null; filters: { customer: string | null; product: string | null }; panels: Panel[] }

const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function PanelView({ panel }: { panel: Panel }) {
  switch (panel.kind) {
    case "kpis":
      return <div className="panel wide"><KpiRow items={panel.items} /></div>;
    case "chart": {
      const timeline = panel.by === "month" || panel.by === "week";
      return (
        <div className={`panel ${timeline || panel.points.length > 8 ? "wide" : ""}`}>
          <h3>{panel.title}</h3>
          <BarChart
            label={panel.title}
            shape={timeline ? "columns" : "bars"}
            format={panel.measure === "revenue" ? "money" : "number"}
            points={panel.points.map((p) => ({ label: p.key, value: p.value }))}
          />
        </div>
      );
    }
    case "table":
      return (
        <div className="panel">
          <h3>{panel.title}</h3>
          <DataTable columns={panel.columns} rows={panel.rows} empty="Nothing in this period." />
        </div>
      );
    case "activity":
      return (
        <div className="panel activity">
          <h3>Happening now</h3>
          {panel.draft !== undefined && (
            <ul>
              <li>
                <strong>Draft order</strong>
                {panel.draft ? (
                  <span>{panel.draft.customer ?? "no customer yet"}: {panel.draft.items.map((i) => `${i.quantity} × ${i.product}`).join(", ") || "no items"}</span>
                ) : (
                  <span className="muted">none</span>
                )}
              </li>
            </ul>
          )}
          {panel.imports && (
            <ul>
              {panel.imports.length ? panel.imports.map((i) => (
                <li key={i.started_at}><strong>Import</strong> <StatusPill status={i.status} /> <span>{i.rows_done} of {i.total_rows} rows{i.rows_failed ? `, ${i.rows_failed} failed` : ""}</span> <span className="muted">{when(i.started_at)}</span></li>
              )) : <li><strong>Imports</strong> <span className="muted">none</span></li>}
            </ul>
          )}
          {panel.reports && (
            <ul>
              {panel.reports.length ? panel.reports.map((r) => (
                <li key={r.started}><strong>Report {r.year}</strong> <StatusPill status={r.status} /> <span className="muted">{r.step} · {when(r.started)}</span></li>
              )) : <li><strong>Reports</strong> <span className="muted">none</span></li>}
            </ul>
          )}
          {panel.events && (
            <ul>
              {panel.events.length ? panel.events.map((e) => (
                <li key={e.at + e.summary}><strong>{e.name}</strong> <span>{e.summary}</span> <span className="muted">{when(e.at)}</span></li>
              )) : <li><strong>Events</strong> <span className="muted">none yet</span></li>}
            </ul>
          )}
        </div>
      );
  }
}

function DashboardWidget() {
  const { data, error } = useTool<Dashboard>("Dashboard");
  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Building your dashboard…</div>;
  const subtitle = `${data.period.from} to ${data.period.to}${data.compared_to ? ` · compared with ${data.compared_to.label}` : ""}`;
  return (
    <Card title={data.title} subtitle={subtitle}>
      <div className="panels">{data.panels.map((p, i) => <PanelView key={i} panel={p} />)}</div>
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<DashboardWidget />);
