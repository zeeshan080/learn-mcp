/**
 * PlanCard (step 20): shown by get_my_plan. The company's plan, this month's usage and the
 * plans on offer. For an admin, each better plan has an "Upgrade" button that asks the chat app
 * to open the signed Stripe Checkout link IN THE BROWSER (app.openLink). There is no checkout,
 * card field or price change in here: the widget only shows what the server decided, and the
 * plan changes only when Stripe's webhook confirms a payment.
 */
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Card, StatusPill, formatValue } from "../shared/components";
import { useTool } from "../shared/useTool";
import "../shared/styles.css";

interface PlanInfo { id: string; name: string; monthly_units: number; price_usd: number; features: string[] }
interface Status {
  plan: { id: string; name: string; status: string; monthly_units: number; features: string[] };
  usage: { month: string; used: number; remaining: number; resets_on: string };
  plans: PlanInfo[];
  upgrade_links: Record<string, string> | null;
  can_upgrade: boolean;
  test_mode: boolean;
}

const FEATURES: Record<string, string> = { reports: "Year-end reports", imports: "Bulk imports" };

function PlanCard() {
  const { app, data, error } = useTool<Status>("PlanCard");
  const [problem, setProblem] = useState<string | null>(null);
  if (error) return <div className="card error">{error}</div>;
  if (!data) return <div className="card muted">Loading your plan…</div>;

  const share = Math.min(100, (data.usage.used / Math.max(1, data.plan.monthly_units)) * 100);
  const open = async (url: string) => {
    setProblem(null);
    try {
      const result = await app?.openLink({ url });
      if (!app || result?.isError) setProblem(`Your app couldn't open the page. Open this link in your browser: ${url}`);
    } catch {
      setProblem(`Your app couldn't open the page. Open this link in your browser: ${url}`);
    }
  };

  return (
    <Card
      title={`${data.plan.name} plan`}
      subtitle={<><StatusPill status={data.plan.status === "active" ? "done" : "waiting"} label={data.plan.status} />{data.test_mode ? " · Stripe test mode" : ""}</>}
    >
      <div className={`meter ${data.usage.remaining === 0 ? "full" : ""}`} role="meter" aria-valuemin={0} aria-valuemax={data.plan.monthly_units} aria-valuenow={data.usage.used} aria-label="Units used this month">
        <div style={{ width: `${share}%` }} />
      </div>
      <p className="sub">
        {formatValue(data.usage.used, "number")} of {formatValue(data.plan.monthly_units, "number")} units used in {data.usage.month} · {formatValue(data.usage.remaining, "number")} left · resets {data.usage.resets_on}
      </p>
      <div className="plans">
        {data.plans.map((p) => (
          <div key={p.id} className={`plan-card ${p.id === data.plan.id ? "current" : ""}`}>
            <h3>{p.name}</h3>
            <div className="price">{p.price_usd ? `$${p.price_usd}` : "Free"}<span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>{p.price_usd ? " / month" : ""}</span></div>
            <div className="muted">{formatValue(p.monthly_units, "number")} units a month</div>
            <div className="muted">{p.features.length ? p.features.map((f) => FEATURES[f] ?? f).join(", ") : "Sales, search, dashboards, orders"}</div>
            <div className="row">
              {p.id === data.plan.id ? (
                <StatusPill status="done" label="Current plan" />
              ) : data.upgrade_links?.[p.id] ? (
                <button className="primary" onClick={() => void open(data.upgrade_links![p.id]!)}>Upgrade on Stripe ↗</button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
      {!data.can_upgrade && <p className="muted">Only a company admin can upgrade.</p>}
      {problem && <div className="error">{problem}</div>}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<PlanCard />);
