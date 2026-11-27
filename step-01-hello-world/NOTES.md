**Step 01: Hello World — my notes**  
**Live MCP URL:** [https://learn-mcp-step-01.zeeshan080.workers.dev/mcp](https://learn-mcp-step-01.zeeshan080.workers.dev/mcp "https://learn-mcp-step-01.zeeshan080.workers.dev/mcp")  
**What I built**  
A small remote MCP server on Cloudflare Workers with two tools:  
- **`greet`** takes a `name` (1 to 100 characters) and says hello: "Hello, Zeeshan! Welcome to Stockroom."  
- **`get_time`** gives the current date and time. It uses Pakistan time (`Asia/Karachi`) unless you pass another IANA timezone, such as `Europe/London`. An unknown timezone is rejected with a message that shows correct examples.  
Both tools are marked read-only (`readOnlyHint: true`), because they change nothing. `get_time` is not idempotent, because its answer changes every time. Each tool returns a short text answer for the model plus `structuredContent` that matches its `outputSchema`.  
It works in Claude (`claude.png`) and ChatGPT (`chatgpt.png`).  
**How it is put together**  
  
|  |  |  
| - | - |  
| **File** |  **What it does** |  
| `src/index.ts` |  The Worker's entry point. It creates the MCP handler **once**, with `createMcpHandler(createServer, { route: "/mcp" })`, and passes every request to it |  
| `src/server.ts` |  `createServer()`, the factory that builds a **new** `McpServer` with both tools for each request |  
| `test/stateless.test.ts` |  Tests that run inside the real Workers runtime |  
| `wrangler.jsonc` |  Cloudflare settings: Worker name `learn-mcp-step-01`, today's compatibility date, no `nodejs_compat` flag |  
  
   
**Choices I made**  
- **A fresh server for every request.** The handler is created once, but it gets the factory, not a server. So nothing about one request is kept for the next. It doesn't matter yet, because these tools don't know who is calling. From Step 4 they will, and one shared server could then answer one company with another company's data.  
- **What my test proves, and what it doesn't.** The test sends 20 `greet` calls at the same moment and checks that each gets its own name back. I broke the code on purpose (one shared server) and the test still passed, because these two tools keep no state. So the test proves the server handles many calls at once. The factory pattern is what protects us once tools know who is calling.  
- **Pakistan time by default**, because that is where I work. Any other timezone is one argument away.  
- **`@cloudflare/vitest-plugin`** for tests, because Cloudflare renamed `@cloudflare/vitest-pool-workers` to it and no longer updates the old name.  
- **Exact versions pinned:** `agents` 0.34.1 needs `@modelcontextprotocol/server` exactly 2.4.0 (Cloudflare's page still says 2.3.1).  
- **No secrets** in this step, so there is no `.dev.vars` file.  
**How to run, test and deploy**  
```  
cd step-01-hello-world  
 npm install  
 npm run dev        # local server at http://localhost:8787/mcp  
 npm test           # tests in the Workers runtime  
 npm run typecheck  # wrangler types && tsc  
 npm run deploy     # publishes learn-mcp-step-01 to Cloudflare  
   
```  
To try it by hand, run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP** and connect to `http://localhost:8787/mcp`.  
The 2026-07-28 spec has no handshake. If you call the server with `curl`, every request needs the `mcp-protocol-version` and `mcp-method` headers (plus `mcp-name` for `tools/call`), and a `params._meta` object with the protocol version and client details. Without them the server answers with a clear error.  
**What I learned**  
Cloudflare's dashboard page for choosing a `workers.dev` name returned 404 for my new account, so I set the name (`zeeshan080`) through the Cloudflare API with my Wrangler login instead.  
