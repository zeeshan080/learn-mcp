import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

/*
 * The handler is created ONCE, when the Worker starts.
 * We hand it the factory function itself (createServer), not a server we built,
 * so it can build a fresh MCP server for every request. No request data is ever
 * kept here at module level.
 */
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  // Cloudflare calls this for every incoming HTTP request.
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
