/**
 * Step 17: timing "spans" for the slow parts of a request (database transactions, queue sends,
 * Workflow starts), written as one structured JSON log line each. Cloudflare's automatic traces
 * (wrangler.jsonc: observability.traces) already time fetch, D1, KV, Durable Objects and queues;
 * these add our own names and the outcome, and Workers Logs can filter and chart them:
 *   event = "span", name = "db.transaction" | "queue.send" | "workflow.create", ms, ok
 * Only names, timings, IDs and outcomes are logged: never arguments, rows or secrets.
 */
export async function span<T>(name: string, attributes: Record<string, string | number>, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let ok = false;
  try {
    const result = await work();
    ok = true;
    return result;
  } finally {
    console.log(JSON.stringify({ event: "span", name, ms: Date.now() - started, ok, ...attributes }));
  }
}
