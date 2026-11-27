import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

/*
 * The handler is created ONCE, when the Worker starts.
 * We hand it a factory, not a server we built, so it can build a fresh MCP server for
 * every request. No request data is ever kept here at module level.
 *
 * The handler also owns `notify`. When a tool creates or deletes a note, we publish
 * "the resource list changed". It is only delivered to apps that have a
 * subscriptions/listen stream open on THIS copy of the Worker right now: the notifier
 * lives in this copy's memory, and Cloudflare runs many copies. That is fine here,
 * because apps also re-read resources/list whenever they need it. Delivering changes
 * to every copy needs a shared channel, which the Events step (15) covers.
 */
const handler = createMcpHandler(
  () => createServer({ onNotesChanged: () => handler.notify.resourcesChanged() }),
  { route: "/mcp" },
);

export default {
  // Cloudflare calls this for every incoming HTTP request.
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
