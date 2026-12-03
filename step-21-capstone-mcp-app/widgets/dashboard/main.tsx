/**
 * InventoryDashboard: shown by show_inventory_dashboard. The model chose the panels for the
 * question; the server filled them with this company's live data; this only draws them, with
 * the shared blocks: KPI cards and charts full width, tables two to a row.
 */
import { createRoot } from "react-dom/client";
import { BarChart, Card, DataTable, KpiRow, type Column, type Format, type KpiItem } from "../shared/components";
import { useTool } from "../shared/useTool";
import "../shared/styles.css";

type Panel =
  | { kind: "kpis"; items: KpiItem[] }
  | { kind: "chart"; title: string; format: Format; shape: "bars" | "columns"; points: { key: string; value: number }[] }
  | { kind: "table"; title: string; columns: Column[]; rows: Record<string, unknown>[] };
interface Dashboard { title: string; days: number; panels: Panel[] }

function PanelView({ panel }: { panel: Panel }) {
  if (panel.kind === "kpis") return <div className="panel wide"><KpiRow items={panel.items} /></div>;
  if (panel.kind === "chart") {
    return (
      <div className="panel wide">
        <h3>{panel.title}</h3>
        <BarChart label={panel.title} shape={panel.shape} format={panel.format} points={panel.points.map((p) => ({ label: p.key, value: p.value }))} />
      </div>
    );
  }
  return (
    <div className="panel">
      <h3>{panel.title}</h3>
      <DataTable columns={panel.columns} rows={panel.rows} empty="Nothing here: all clear." />
    </div>
  );
}

function InventoryDashboard() {
  const { data, error } = useTool<Dashboard>("InventoryDashboard");
  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Building your dashboard…</div>;
  return (
    <Card title={data.title} subtitle={`Live stock · sales and receipts over the last ${data.days} days`}>
      <div className="panels">{data.panels.map((p, i) => <PanelView key={i} panel={p} />)}</div>
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<InventoryDashboard />);
