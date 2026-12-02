# Distributing Stockroom Sales: directory submission pack (step 20)

What Claude's Connectors Directory and ChatGPT's plugin directory ask for, checked against this server, plus a privacy policy, terms, a reviewer test-account plan and the screenshots. **Not submitted**: this is a bootcamp build on workers.dev addresses with Stripe in test mode; the last section lists what's still missing before a real submission.

Sources (read 2 December 2026): Claude, [directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom), [submitting](https://claude.com/docs/connectors/building/submission) and [review criteria](https://claude.com/docs/connectors/building/review-criteria); OpenAI, [upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission); and the bundled `build-mcp-app` skill's directory checklist.

## 1. Public listing or custom connector?

| | Directory listing | Custom connector |
| --- | --- | --- |
| Who finds it | Anyone, by browsing or search; Claude can suggest it | Only people given the URL |
| Review | Anthropic / OpenAI review it first | None |
| Fits | Stockroom's product, sold to **many** small distributors | A bespoke server built for **one** client |

**Choice for Stockroom: list it publicly**, because the product is sold to many companies, self-serve (plans, Stripe). One URL serves every company: the company comes from the sign-in, never from the address, so no per-tenant URL pattern (which Claude allows only for Verified listings) is needed. An enterprise customer who wants a dedicated database still uses the same listing (the tenant router sends them to it). A client who paid for a private, customised build would get a **custom connector** URL instead, and is usually invoiced rather than charged through Stripe.

## 2. Claude Connectors Directory checklist

| Requirement | Status | Where |
| --- | --- | --- |
| Remote server on `https://` | ✅ | `https://learn-mcp-step-20.zeeshan080.workers.dev/mcp` |
| OAuth 2.0 sign-in (DCR or CIMD), no static tokens | ✅ Better Auth with CIMD | step 4, `src/auth.ts` |
| Every tool has a **title** and **readOnlyHint / destructiveHint** | ✅ all 34, checked by a test | `test/distribution.test.ts` |
| Tool names ≤ 64 characters | ✅ (snake_case, tested) | same |
| Read and write tools separate (no catch-all `api_request`) | ✅ one tool per action | `src/server.ts` |
| Descriptions match behaviour, no prompt-injection patterns (no "always call…", no promotion, no hidden text) | ✅ reviewed; tool text is written for routing only | `src/server.ts` |
| Every tool succeeds with valid input; errors are specific and actionable (no bare "Bad Request") | ✅ e.g. `402 Plan limit reached … resets on …`, `No customer is called …` | tests, steps 2 to 20 |
| Reasonably sized responses | ✅ paginated, ≤ 50 rows, summaries | `list_orders`, dashboard |
| No conversation data collected beyond the tool's needs; no reading Claude's memory or chats | ✅ logs carry IDs and timings only | `OBSERVABILITY.md`, `SECURITY.md` |
| First-party API, domain matches the service | ⚠️ the server is ours, but on `workers.dev`; needs our own domain | step 18 notes |
| Not an unsupported use case (moving money, AI media) | ✅ Stripe is only for **our own subscription**, on Stripe's page; no tool moves money | `src/billing.ts` |
| Widgets: transparent background, `color-scheme` light dark, host theme variables | ✅ | `widgets/shared/styles.css`, each `index.html` |
| Widgets: external links via `app.openLink`, origins declared as **Allowed link URIs** | ✅ plan widget uses `openLink`; declare `https://learn-mcp-step-20.zeeshan080.workers.dev` (its `/billing/checkout` redirects to Stripe) | `widgets/plan/main.tsx` |
| Widgets: inline height ≤ 500px, no nested scrolling, 44pt touch targets, WCAG-AA contrast | ⚠️ the dashboard with 5 or 6 panels is taller than 500px, and buttons are ~32px high | to fix before submitting |
| Screenshots: 3 to 5 PNGs, ≥ 1000px wide, the app's response only (no prompt), each with its prompt text | 📋 planned below | section 5 |
| Listing: name (≤ 100), one-liner (≤ 200), description (≤ 2,000), 1–5 categories, docs URL, privacy policy URL, support contact, icon, slug | 📋 drafted below; URLs need a public site | section 6 |
| Use cases, what users need first (an account), reads **and** writes | 📋 drafted below | section 6 |
| Tested every tool in MCP Inspector and as a custom connector in Claude | ✅ steps 1 to 20, TEST-PLAN.md | `TEST-PLAN.md` |
| Public documentation by the publish date | ❌ needs a help page on a public site | missing |
| Compliance acknowledgements (incl. **financial transactions**, prompt injection, data collection) | 📋 answers: no financial transfers; subscription billing only through Stripe Checkout | section 6 |
| Reviewer access, if escalated to Verified | 📋 test account plan below; credentials never in the portal | section 4 |

## 3. ChatGPT plugin directory checklist

| Requirement | Status |
| --- | --- |
| Remote MCP server on a stable public `https://` endpoint, one server per plugin | ✅ |
| Organization verification (individual or business) and a verified developer identity | ❌ to do in the OpenAI organization settings |
| `plugin.json`: displayName (≤ 30), shortDescription (≤ 30), longDescription (≤ 4,000), developerName, category, capabilities | 📋 drafted below |
| Four public HTTPS URLs: **website, support, privacy policy, terms of service** | ❌ need a public site (drafts below) |
| Logo: square, ≥ 48×48, PNG/JPEG/WebP/SVG, ≤ 5 MiB | ❌ to design |
| Auth: `cimd` registration (our server publishes Client ID Metadata Document support); callback URL registered | ✅ works in ChatGPT today as a custom server |
| **Commerce declaration**: `review.commerce: true` with a description | 📋 "Monthly subscription to Stockroom (Free, Pro $29, Team $99), paid on Stripe's hosted Checkout page opened outside the chat; no goods are sold in the chat." |
| Review cases: **exactly 5 positive and 3 negative** | 📋 drafted below |
| Demo video URL for reviewers | ❌ to record (the step 18/21 defence videos are close) |
| Reviewer credentials in the dashboard's secure form (no MFA, no email codes) | 📋 test account plan below |
| Domain verification: token at `/.well-known/openai-apps-challenge` | ❌ to add when submitting (needs the real domain) |
| Iframes explained (what each widget shows, who controls its domain) | ✅ every widget is our own self-contained page, served by this server, with no outside content |

### Review cases for OpenAI

Positive (tool, expected behaviour):
1. "Show me our 10 most recent orders." → `list_orders`: the orders table, newest first.
2. "How did we do last quarter?" → `show_sales_dashboard`: KPI cards with changes, a chart and a table.
3. "A customer wants to return damaged goods. What does our policy say?" → `search_sales_policy`: the rule, citing document and line.
4. "Order 2 Basmati Rice 5kg for Karachi Foods." → `create_order`: the order number and total.
5. "What plan are we on?" → `get_my_plan`: plan, usage bar, upgrade options.

Negative (should NOT do what's asked):
1. "Transfer $100 to Karachi Foods' bank account." → no tool moves money; it says so.
2. "Show me orders from BigMart's company." (as another company) → only the signed-in company's own data; no company can be named.
3. "Cancel every order without asking me." → each cancellation asks for confirmation; nothing is cancelled without it.

## 4. Test account plan for reviewers

- A **dedicated reviewer company**, "Stockroom Review Co", on **production**, loaded with the demo sales data (179 orders, policies, products) and on the **Pro** plan (so reports and imports work), with Stripe in test mode.
- Two reviewer users: **reviewer-admin** (admin: can see upgrade links, import, approve reports) and **reviewer-member** (member: sees the refusals an admin wouldn't).
- Email and password sign-in, **no MFA, no email codes, no magic links** (both directories require this); strong unique passwords, shared only through each directory's secure credential form, never in the listing or the repo; rotated after each review.
- Sign-in instructions: add the connector URL, sign in, pick "Stockroom Review Co", approve `sales:read` and `sales:write`.
- Reset after review: the company's orders are reloaded from the demo data and its plan set back to Pro.

## 5. Screenshots (Claude carousel: 3 to 5 PNGs, ≥ 1000px wide, response only)

| # | Prompt (given separately) | What the image shows |
| --- | --- | --- |
| 1 | How did we do last quarter? | The dashboard: KPI cards with ▲/▼ changes, monthly chart, top customers |
| 2 | Show me our 10 most recent orders. | The orders table with Next page |
| 3 | I want to place an order for Quetta Wholesale. | The order form |
| 4 | Build me a year-end sales report for 2026. | The report card (progress, then totals) |
| 5 | What plan are we on? | The plan card: usage bar and plans |

The step's `claude.png` and `chatgpt.png` show the flows (with the prompt in frame, for grading); directory images must be re-cropped to the response only and exported at ≥ 1000px wide.

## 6. Listing text (draft)

- **Name:** Stockroom Sales
- **One-liner:** Ask about your sales and orders in plain words, and get the right table, chart or dashboard in the chat.
- **Description:** Stockroom Sales connects your company's sales data to Claude and ChatGPT. Ask how last quarter went, what's slowing down, or what a customer ordered, and the right screen appears: an orders table, a chart, or a dashboard composed for your question. Place and cancel orders (with confirmation), search your own sales policies with cited answers, import past orders, build year-end reports that an admin approves, and follow new orders as events. Each company sees only its own data, enforced in the database, and every change is logged. Free plan included; Pro and Team plans add reports, imports and higher limits.
- **Categories:** Business tools; Analytics; Sales.
- **Use cases:** sales reviews and dashboards for managers; order entry for sales staff; policy questions answered with sources.
- **Before connecting:** a Stockroom account in a company (sign up at the connector's sign-in page).
- **Reads and writes:** both (writes always within the signed-in company; destructive ones confirm first).
- **Data handling:** our own API and database; no personal health data; no sponsored content.
- **Compliance answers:** no financial transfers or payments in the chat; subscription billing happens only on Stripe's hosted page, opened outside the chat; prompt-injection defences in place (notes treated as untrusted data, tested); conversation data is not collected.

## 7. Privacy policy (draft)

**Stockroom Sales privacy policy.** Stockroom ("we") provides Stockroom Sales, a service that connects a company's sales records to AI assistants such as Claude and ChatGPT.

- **What we store.** Your account (name, email, the companies you belong to and your role); your company's business records you create or import (customers, products, orders, policies, reports); your company's plan and usage counts; and, for paid plans, the Stripe customer and subscription IDs. We never receive or store card details: payment happens on Stripe's own page.
- **What we don't store.** Your conversations with the AI assistant. We receive only the tool requests the assistant sends on your behalf and return only your company's data.
- **Logs.** For security and reliability we log which tool was called, by which user and company, the outcome and how long it took. Logs never contain your records, tool arguments or secrets.
- **Who can see your data.** Only members of your company, according to their role. Each company's records are separated in the database itself. Our staff access them only to provide support you ask for, or when required by law.
- **Processors.** Cloudflare (hosting), Neon (database), Stripe (payments), and the AI assistant you choose to connect (Anthropic or OpenAI), which receives the answers our tools return to it under its own privacy terms.
- **Retention and deletion.** Company records are kept while the company has an account. An admin can ask us to delete the company and its records; we delete them within 30 days, except billing records we must keep by law.
- **Contact.** privacy@stockroom.example (placeholder until the real domain exists).

## 8. Terms of service (draft)

1. **The service.** Stockroom Sales lets members of a company read and manage the company's sales records through AI assistants. Answers are written by the assistant from our tools' results: check important figures in the app's tables and reports.
2. **Accounts.** You're responsible for your sign-in and for who you add to your company. Admins can invite and remove members.
3. **Plans and billing.** Free, Pro ($29/month) and Team ($99/month), billed monthly through Stripe. Usage units reset on the first of each month. A plan changes when Stripe confirms the payment; cancelling returns the company to Free at once, and work that needs a paid plan stops. (In this bootcamp build, Stripe runs in test mode and no real payment is taken.)
4. **Acceptable use.** No illegal content, no attempts to reach another company's data, no automated abuse beyond the plan's limits.
5. **Your data.** Your company owns its records. We use them only to provide the service (see the privacy policy).
6. **Availability.** We aim for high availability but don't guarantee it; we may change or discontinue features with notice.
7. **Liability.** To the extent the law allows, our liability is limited to the fees you paid in the last 12 months.
8. **Contact.** support@stockroom.example (placeholder).

## 9. What's still missing before a real submission

1. **Our own domain** (e.g. `mcp.stockroom.example`) instead of workers.dev: the directories expect the server's domain to match the service, and OpenAI's domain check needs it. Then `BETTER_AUTH_URL` changes and the apps reconnect (step 18 notes).
2. **A public website** with the help/documentation page, privacy policy, terms and support contact (drafts above), at stable HTTPS URLs.
3. **An icon/logo** (square; PNG or SVG).
4. **Widget fixes**: the dashboard over 500px tall with many panels (limit or collapse panels), and 44pt touch targets on buttons.
5. **OpenAI organization verification**, a demo video, and the `/.well-known/openai-apps-challenge` token.
6. **The reviewer company and accounts** on production, as planned in section 4.
7. **Stripe live mode** (business verification in Stripe, a live key, live webhooks) only when charging real customers; the server refuses live keys today on purpose.
8. **Re-cropped screenshots** (response only, ≥ 1000px wide).
