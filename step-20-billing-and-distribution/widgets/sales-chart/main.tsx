/**
 * SalesChart: shown by get_sales_summary. Revenue per month (as columns, a timeline) or per
 * product or customer (as bars, a ranking), drawn with the shared BarChart block (step 19).
 */
import { createRoot } from "react-dom/client";
import { BarChart, Card, formatValue } from "../shared/components";
import { useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Row { key: string; orders: number; units: number; revenue: number }
interface Summary { group_by: string; rows: Row[]; shown_revenue: number }

function SalesChart() {
  const { data, error } = useTool<Summary>("SalesChart");
  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Loading sales…</div>;
  return (
    <Card title={`Sales by ${data.group_by}`} subtitle={`Revenue shown: ${formatValue(data.shown_revenue, "money")}`}>
      <BarChart
        label={`Revenue by ${data.group_by}`}
        shape={data.group_by === "month" ? "columns" : "bars"}
        points={data.rows.map((r) => ({ label: r.key, value: r.revenue, hint: `${r.key}: ${formatValue(r.revenue, "money")} from ${r.orders} orders, ${r.units} units` }))}
      />
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
