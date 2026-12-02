/**
 * Step 19: the widget library. Every Stockroom widget (orders table, sales chart, order form,
 * report card, dashboard) is built from these few blocks, so they look and behave the same and
 * follow the chat app's theme (colours come from the host via useHostStyles, see styles.css).
 *
 *   Card        a titled panel                    KpiRow / KpiCard  headline numbers with change
 *   BarChart    bars (rankings) or columns (time) DataTable         typed columns, numbers right-aligned
 *   StatusPill  a coloured status word            Field             a labelled form control
 *
 * Every block takes plain data (strings and numbers) and formats it the same way. None of
 * them renders HTML from data: React escapes all text, so a customer or note can't inject markup.
 */
import type { ReactNode } from "react";

export type Format = "text" | "money" | "number" | "percent";

/** One way to show a number everywhere: whole units for money, one decimal for percentages. */
export function formatValue(value: unknown, format: Format = "text"): string {
  if (value === null || value === undefined) return "–";
  if (format === "text" || typeof value !== "number") return String(value);
  if (format === "percent") return `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
  return value.toLocaleString("en-US", { maximumFractionDigits: format === "money" ? 0 : 2 });
}

export function Card({ title, subtitle, actions, children }: { title: string; subtitle?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>{title}</h2>
          {subtitle ? <p className="sub">{subtitle}</p> : null}
        </div>
        {actions ? <div className="card-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

/** "+12.5%" in green, "−8%" in red, nothing when there's no comparison. */
export function Change({ pct }: { pct: number | null | undefined }) {
  if (pct === null || pct === undefined) return null;
  const tone = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
  return <span className={`change ${tone}`}>{pct > 0 ? "▲" : pct < 0 ? "▼" : "■"} {Math.abs(pct).toLocaleString("en-US", { maximumFractionDigits: 1 })}%</span>;
}

export interface KpiItem { label: string; value: number | null; format: Format; change_pct?: number | null; previous?: number | null; note?: string }

export function KpiCard({ item }: { item: KpiItem }) {
  return (
    <div className="kpi">
      <div className="kpi-label">{item.label}</div>
      <div className="kpi-value">{formatValue(item.value, item.format)}</div>
      <div className="kpi-foot">
        <Change pct={item.change_pct} />
        {item.previous !== null && item.previous !== undefined ? <span className="muted"> from {formatValue(item.previous, item.format)}</span> : null}
        {item.note ? <div className="muted kpi-note">{item.note}</div> : null}
      </div>
    </div>
  );
}

export function KpiRow({ items }: { items: KpiItem[] }) {
  return <div className="kpis">{items.map((item) => <KpiCard key={item.label} item={item} />)}</div>;
}

export interface BarPoint { label: string; value: number; hint?: string }

/**
 * Plain SVG, no chart library (the widget stays small and needs nothing from outside).
 * "bars" (horizontal) suit rankings with long names; "columns" suit a timeline.
 */
export function BarChart({ points, shape = "bars", format = "money", label }: { points: BarPoint[]; shape?: "bars" | "columns"; format?: Format; label: string }) {
  if (!points.length) return <p className="muted">No data for this period.</p>;
  const max = Math.max(...points.map((p) => p.value), 1);
  if (shape === "columns") {
    const width = 560;
    const gap = 6;
    const barWidth = Math.max(6, Math.floor(width / points.length) - gap);
    return (
      <svg viewBox={`0 0 ${width} 140`} width="100%" role="img" aria-label={label}>
        {points.map((p, i) => {
          const h = Math.max(2, (p.value / max) * 100);
          const x = i * (barWidth + gap);
          return (
            <g key={p.label}>
              <rect x={x} y={110 - h} width={barWidth} height={h} rx="3" fill="var(--accent)">
                <title>{p.hint ?? `${p.label}: ${formatValue(p.value, format)}`}</title>
              </rect>
              {points.length <= 16 || i % 2 === 0 ? (
                <text x={x + barWidth / 2} y={126} fontSize="9" textAnchor="middle" fill="var(--muted)">{p.label.length > 7 ? p.label.slice(2) : p.label}</text>
              ) : null}
            </g>
          );
        })}
      </svg>
    );
  }
  const barHeight = 20;
  const labelWidth = 150;
  const width = 560;
  const chartWidth = width - labelWidth - 90;
  return (
    <svg viewBox={`0 0 ${width} ${points.length * (barHeight + 8)}`} width="100%" role="img" aria-label={label}>
      {points.map((p, i) => {
        const y = i * (barHeight + 8);
        const w = Math.max(2, (p.value / max) * chartWidth);
        return (
          <g key={p.label}>
            <text x={labelWidth - 8} y={y + barHeight * 0.7} textAnchor="end" fontSize="12" fill="var(--text)">{p.label.length > 22 ? `${p.label.slice(0, 21)}…` : p.label}</text>
            <rect x={labelWidth} y={y} width={w} height={barHeight} rx="4" fill="var(--accent)">
              <title>{p.hint ?? `${p.label}: ${formatValue(p.value, format)}`}</title>
            </rect>
            <text x={labelWidth + w + 6} y={y + barHeight * 0.7} fontSize="12" fill="var(--muted)">{formatValue(p.value, format)}</text>
          </g>
        );
      })}
    </svg>
  );
}

export interface Column { key: string; label: string; format: Format }

export function DataTable({ columns, rows, empty = "Nothing to show." }: { columns: Column[]; rows: Record<string, unknown>[]; empty?: string }) {
  if (!rows.length) return <p className="muted">{empty}</p>;
  return (
    <table>
      <thead>
        <tr>{columns.map((c) => <th key={c.key} className={c.format === "text" ? "" : "num"}>{c.label}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>
            {columns.map((c) => (
              <td key={c.key} className={c.format === "text" ? "" : "num"}>
                {c.format === "percent" && typeof row[c.key] === "number" ? <Change pct={row[c.key] as number} /> : formatValue(row[c.key], c.format)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const TONE: Record<string, string> = {
  done: "ok", published: "ok", completed: "ok",
  running: "busy", awaiting_approval: "wait", input_required: "wait", waiting: "wait",
  refused: "bad", failed: "bad", expired: "bad", cancelled: "bad",
};

export function StatusPill({ status, label }: { status: string; label?: string }) {
  return <span className={`pill ${TONE[status] ?? "busy"}`}>{label ?? status.replace(/_/g, " ")}</span>;
}

export function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
    </div>
  );
}
