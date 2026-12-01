/**
 * SalesChart: shown by get_sales_summary. A bar chart of revenue per month, product or
 * customer, drawn as plain SVG (no chart library, so the widget stays small).
 */
import { createRoot } from "react-dom/client";
import { money, useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Row { key: string; orders: number; units: number; revenue: number }
interface Summary { group_by: string; rows: Row[]; shown_revenue: number }

function SalesChart() {
  const { data, error } = useTool<Summary>("SalesChart");
  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Loading sales…</div>;
  if (!data.rows.length) return <div className="card muted">No sales in this period.</div>;

  const max = Math.max(...data.rows.map((r) => r.revenue), 1);
  const barHeight = 22;
  const labelWidth = 150;
  const width = 560;
  const chartWidth = width - labelWidth - 90;
  const height = data.rows.length * (barHeight + 8);

  return (
    <div className="card">
      <h2>Sales by {data.group_by}</h2>
      <p className="sub">Revenue shown: {money(data.shown_revenue)}</p>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%" role="img" aria-label={`Revenue by ${data.group_by}`}>
        {data.rows.map((r, i) => {
          const y = i * (barHeight + 8);
          const w = Math.max(2, (r.revenue / max) * chartWidth);
          return (
            <g key={r.key}>
              <text x={labelWidth - 8} y={y + barHeight * 0.7} textAnchor="end" fontSize="12" fill="var(--text)">{r.key}</text>
              <rect x={labelWidth} y={y} width={w} height={barHeight} rx="4" fill="var(--accent)">
                <title>{`${r.key}: ${money(r.revenue)} from ${r.orders} orders, ${r.units} units`}</title>
              </rect>
              <text x={labelWidth + w + 6} y={y + barHeight * 0.7} fontSize="12" fill="var(--muted)">{money(r.revenue)}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
