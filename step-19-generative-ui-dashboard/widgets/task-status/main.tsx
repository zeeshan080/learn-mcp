/**
 * TaskStatus: shown by generate_sales_report and get_report_status (step 14). It follows a
 * report run: while it's building it shows the current step and checks again every 2 seconds
 * (calling get_report_status through the host, with the user's own sign-in), and when the
 * report is ready it shows the totals, a bar per month and the top products and customers.
 * Step 19: built from the shared blocks (Card, StatusPill, KpiRow, BarChart, DataTable).
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { BarChart, Card, DataTable, KpiRow, StatusPill } from "../shared/components";
import { callTool, useTool } from "../shared/useTool";
import "../shared/styles.css";

interface Summary {
  year: number;
  to_year?: number;
  orders: number;
  revenue: number;
  units: number;
  best_month: { month: string; revenue: number } | null;
  by_month: { month: string; revenue: number }[];
  top_products: { product: string; revenue: number }[];
  top_customers: { customer: string; revenue: number }[];
}
interface Status {
  run_id: string;
  status: string;
  current_step?: string;
  status_reason?: string | null;
  summary: Summary | null;
  /** The question a waiting report asks (step 14), answered with answer_report_question. */
  question?: string | null;
}

const BUSY = ["running", "input_required"];
const LABEL: Record<string, string> = {
  running: "Building",
  input_required: "Waiting for your confirmation",
  awaiting_approval: "Ready: waiting for an admin to approve",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  cancelled: "Cancelled",
  failed: "Failed",
};

function TaskStatus() {
  const { app, data, error } = useTool<{ run_id: string } & Partial<Status>>("TaskStatus");
  const [status, setStatus] = useState<Status | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [answering, setAnswering] = useState(false);
  const [round, setRound] = useState(0); // bumped after an answer, to start polling again
  const runId = data?.run_id;

  // Poll until the run leaves the busy states. Each poll is an ordinary, company-checked tool call.
  useEffect(() => {
    if (!app || !runId) return;
    let stopped = false;
    const poll = async () => {
      try {
        const next = await callTool<Status>(app, "get_report_status", { run_id: runId });
        if (stopped) return;
        setStatus(next);
        if (BUSY.includes(next.status)) setTimeout(poll, 2000);
      } catch (e) {
        if (!stopped) setPollError(e instanceof Error ? e.message : String(e));
      }
    };
    void poll();
    return () => {
      stopped = true;
    };
  }, [app, runId, round]);

  // The buttons send the answer as an ordinary tool call, with the user's own sign-in: the
  // server accepts it only from the person who started the report, in the same company.
  const answer = async (accept: boolean) => {
    if (!app || !runId) return;
    setAnswering(true);
    try {
      await callTool(app, "answer_report_question", { run_id: runId, continue: accept });
      setRound((n) => n + 1);
    } catch (e) {
      setPollError(e instanceof Error ? e.message : String(e));
    } finally {
      setAnswering(false);
    }
  };

  if (error || pollError) return <div className="card error">{error ?? pollError}</div>;
  if (!runId) return <div className="card muted">Starting the report…</div>;
  const current = status ?? (data as Status);
  const s = current?.summary;
  const years = s ? (s.to_year && s.to_year !== s.year ? `${s.year}–${s.to_year}` : `${s.year}`) : "";

  return (
    <Card
      title={`Sales report ${years}`}
      subtitle={
        <>
          <StatusPill status={current?.status ?? "running"} label={LABEL[current?.status ?? "running"]} />
          {current && BUSY.includes(current.status) && current.current_step ? ` · ${current.current_step}` : ""}
          {current?.status_reason ? ` · ${current.status_reason}` : ""}
        </>
      }
    >
      {current?.status === "input_required" && current.question ? (
        <div className="question">
          <p>{current.question}</p>
          <button type="button" disabled={answering} onClick={() => void answer(true)}>Continue</button>{" "}
          <button type="button" disabled={answering} onClick={() => void answer(false)}>Cancel report</button>
        </div>
      ) : (
        !s && current && BUSY.includes(current.status) && <div className="progress" aria-label="In progress"><div /></div>
      )}
      {s && (
        <>
          <KpiRow
            items={[
              { label: "Revenue", value: s.revenue, format: "money" },
              { label: "Orders", value: s.orders, format: "number" },
              { label: "Units", value: s.units, format: "number" },
              ...(s.best_month ? [{ label: "Best month", value: s.best_month.revenue, format: "money" as const, note: s.best_month.month }] : []),
            ]}
          />
          <BarChart label="Revenue per month" shape="columns" points={s.by_month.map((m) => ({ label: m.month, value: m.revenue }))} />
          <div className="two-col">
            <div>
              <h3>Top products</h3>
              <DataTable columns={[{ key: "product", label: "Product", format: "text" }, { key: "revenue", label: "Revenue", format: "money" }]} rows={s.top_products} />
            </div>
            <div>
              <h3>Top customers</h3>
              <DataTable columns={[{ key: "customer", label: "Customer", format: "text" }, { key: "revenue", label: "Revenue", format: "money" }]} rows={s.top_customers} />
            </div>
          </div>
        </>
      )}
    </Card>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
