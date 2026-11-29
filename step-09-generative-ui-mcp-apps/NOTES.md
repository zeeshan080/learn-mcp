# Step 09: Generative UI with MCP Apps — my notes

**Live MCP URL:** https://learn-mcp-step-09.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "Claude and ChatGPT show a real orders table, sales chart and order form for my company's data, chosen from what the user asks, and every widget action goes through the same company checks.")_

## What I built

Three React widgets that render inside the chat, using only the standard `@modelcontextprotocol/ext-apps` APIs (nothing Claude-only or ChatGPT-only):

| Widget | Opened by | What it does |
| --- | --- | --- |
| **OrdersTable** | `list_orders` | The page of orders as a table, with a **Next page** button that calls `list_orders` again (same filters, plus the cursor) from inside the widget |
| **SalesChart** | `get_sales_summary` | Revenue as a bar chart by month, product or customer (plain SVG, no chart library) |
| **OrderForm** | `open_order_form` (new) | Pick a customer and products from **this company's** lists (with today's prices), and **Create order** calls `create_order` from inside the widget |

The model chooses the widget from the request, guided by the tool descriptions: "show my orders" → table, "how are sales trending" → chart, "I want to place an order" (without every detail) → form.

## How it works

1. **Build:** `npm run build:widgets` builds each `widgets/<name>/` (React + TypeScript) with Vite and `vite-plugin-singlefile` into **one self-contained HTML file**: React, the MCP Apps library, the code and the CSS are all inlined. It runs automatically before `dev`, `test`, `typecheck` and `deploy`, and refuses to ship a widget that loads anything from outside. Each file is about 450 KB, or 126 KB gzipped.
2. **Serve:** `scripts/build-widgets.ts` writes the files into `src/widgets.generated.ts` (not committed). The server publishes each as a `ui://stockroom/<name>.html` resource with the MCP Apps type `text/html;profile=mcp-app` (`registerAppResource`).
3. **Link:** `registerAppTool` adds `_meta.ui.resourceUri` to `list_orders`, `get_sales_summary` and `open_order_form`. When the model calls one, the host fetches that page, shows it in a **sandboxed iframe**, and passes the tool's result in (`ontoolresult`).
4. **Talk back:** inside a widget, `app.callServerTool(...)` asks the host to call our server. The host sends it to `/mcp` **with the user's own token**, so the widget gets no special powers: the server verifies the token, resolves the company and applies row-level security, exactly as for the model's own calls.
5. **Theme:** `useHostStyles` applies the host's CSS variables (colours, fonts, light/dark), and the widgets' CSS uses them with fallbacks. `autoResize` keeps the iframe as tall as its content.
6. **Hosts without widgets** ignore `_meta.ui` and show each tool's text answer, which is still complete.

## Why the sandbox shapes the code

The iframe's security policy blocks scripts and styles from anywhere else, and a widget that tries to load them just shows **blank**, with no error. That's why everything is bundled into one file, and why the build script and a test check for outside `src`/`href`.

## Tenant isolation

- **Widget pages hold no data.** They're the same static HTML for every company, and the test checks that no company name is baked in. Data only arrives in tool results.
- **Every call a widget makes is an ordinary tool call** through the host, with the user's token: `list_orders` (paging) and `create_order` (the form) re-check the caller's company and role on that request.
- `open_order_form` offers only the caller's company's customers and products (from `forTenant`). A company with no data gets empty lists.
- The cross-tenant suite still passes. Its resource check now confirms both companies see the **same, data-free** widget pages.

## Tests

`test/widgets.test.ts`: each tool names its widget, each widget resource is a self-contained MCP App page with no company data, the order form's lists come only from the caller's company, and the form's submit (`create_order`) is refused for a company that doesn't have that customer. Plus everything from step 8.

## Behaviour in each client

Tested live on 30 November 2026:

| | Claude (claude.ai, as BigMart, dedicated tier) | ChatGPT (as my company, shared tier) |
| --- | --- | --- |
| SalesChart | ✅ Rendered in the chat ("How have my sales been by month this year?"), 11 monthly bars, dark theme (`claude.png`) | not captured |
| OrdersTable | not captured | ✅ Rendered with 10 orders and the **Next page** button (`chatgpt.png`) |
| OrderForm | not captured | ✅ Opened with Karachi Foods pre-selected. **Create order** inside the widget created **SO-1180** through `create_order` (`chatgpt_2.png`), so the widget → host → server call path works |
| Theme | Dark theme followed. The bars came out grey, because Claude's ring-colour variable is grey: the widget uses the host's colours, as intended | Dark theme followed |
| Differences | Claude labels a widget from an unreviewed custom connector **"Unverified"** next to the tool name, and offers full-screen and "view source" buttons | ChatGPT shows the widget under "Opened …", with an expand button |

Both clients also printed a short text summary under the widget. That's the tool's text content, which the model still reads.

## How to run

```bash
cd step-09-generative-ui-mcp-apps
npm install
npm run build:widgets   # also runs before dev, test, typecheck and deploy
npm test
npm run dev
```

To change a widget, edit `widgets/<name>/main.tsx` (shared pieces are in `widgets/shared/`) and run `npm run build:widgets`. Claude Desktop caches widget pages, so quit it fully and reopen it after a change.

## What this step taught me

- The sandbox decides the architecture: a widget must carry everything it needs.
- A widget is just another client of the same tools, so the security model didn't change.
- _(add your own)_

## Fix added on 30 November 2026 (found in step 10)

Better Auth is built on a server copy's first request and starts its setup in the background. If that first request was one that doesn't wait for it (a visit to `/`, `/login` or an unknown path), Cloudflare dropped the half-finished setup when the request ended, and every later request in that copy crashed with error 1101. `src/index.ts` now waits for the setup (`auth.$context`) on every request, and throws away a failed setup so the next request starts again. See step 10's NOTES.md for how it was found.
