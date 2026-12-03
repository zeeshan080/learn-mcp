# Stockroom Inventory (step 21, the capstone)

**Live MCP server (production):** https://learn-mcp-step-21.zeeshan080.workers.dev/mcp
Staging (used by CI): https://learn-mcp-step-21-staging.zeeshan080.workers.dev/mcp

**Defence video (up to 10 minutes):** _(link here)_
**Demo video (up to 3 minutes):** _(link here)_

## The product

**Stockroom Inventory** is Stockroom's second product, for the same small distributors and retailers: their staff run the stockroom by asking Claude or ChatGPT, and the right screen appears in the chat. A stockroom worker records sales, counts and transfers, builds purchase orders while walking the shelves and receives deliveries; a manager sees what needs attention, approves purchase orders and keeps products and suppliers up to date. Each company's data stays its own.

## Architecture

```mermaid
flowchart LR
  subgraph Apps["AI apps the client already uses"]
    C["Claude (claude.ai / Desktop)"]
    G["ChatGPT"]
  end
  subgraph Worker["Cloudflare Worker: learn-mcp-step-21 (one per environment)"]
    A["/api/auth: Better Auth (OAuth, companies, roles)"]
    M["/mcp: createMcpHandler, a fresh server per request"]
    T["tenant context: company + user + role\nfrom the verified token, re-checked every request"]
    W["4 widgets (ui:// pages)\nstock table, reorder form, PO card, dashboard"]
  end
  D1[("D1: sign-in data only")]
  KV[("Workers KV: settings cache\norg:&lt;id&gt;:settings")]
  DO[["Durable Object per user\norg:&lt;id&gt;:user:&lt;id&gt;\nPO draft + rate limits"]]
  WF[["Workflow per purchase order\nwait → remind → send → wait → remind"]]
  H["Hyperdrive (caching off)"]
  N[("Neon Postgres: stockroom-inventory\nforced row-level security, stockroom_app role")]
  C & G -- "OAuth sign-in" --> A
  C & G -- "MCP over HTTPS" --> M
  A --> D1
  M --> T
  T --> H --> N
  T --> KV
  T --> DO
  T --> WF
  WF --> H
  M --> W
```

- **One deployment serves every company.** The company comes only from the verified token (chosen when the person connects), never from a tool's input; membership and role are re-read from D1 on every request, so a removed or demoted person is affected on their next call.
- **Every query runs in `forTenant()`**: one transaction with the company set (`set_config('app.tenant_id', …, true)`), under **forced row-level security** on every table, as the `stockroom_app` role (no BYPASSRLS, no DELETE, no TRUNCATE).
- **Roles:** a company admin is a **manager** (approves and cancels POs, manages products, suppliers, people and settings); a member is **staff** (looks things up, records stock, builds and submits POs, receives deliveries).

### Data (Neon, 3NF)

`suppliers`, `locations`, `products` (SKU, unit, cost, reorder point and quantity, usual supplier), `stock_movements` (append-only: receipt, sale, adjustment, transfer, count), `purchase_orders` (status, expected date, who decided), `po_lines`, `po_events` (each PO's timeline), plus `company_settings` and `audit_log`. **Stock on hand is never stored**: it's the sum of a product's movements at a location, so it can't disagree with its history; corrections are new movements. Every key and foreign key includes `org_id`.

### Tools (27) and screens (4)

| For | Tools |
| --- | --- |
| Stock | `get_stock_levels` (**stock table**), `record_stock_change` (sale, count, adjustment), `transfer_stock`, `list_stock_movements` |
| Catalogue | `add_product`, `update_product`, `list_suppliers`, `add_supplier` |
| Purchasing | `open_reorder_form` (**reorder form**), `create_purchase_order`, `list_purchase_orders`, `get_purchase_order` (**PO card**), `approve_purchase_order`, `reject_purchase_order`, `receive_delivery`, `cancel_purchase_order` |
| PO draft | `add_to_po_draft`, `view_po_draft`, `clear_po_draft`, `submit_po_draft` |
| Overview | `show_inventory_dashboard` (**dashboard**: the model picks KPI, chart and table panels from a fixed library; the server fills them) |
| Company | `list_my_companies`, `list_company_members`, `invite_member`, `remove_member`, `get_company_settings`, `update_company_settings` |

Every tool has a title and read/write annotations, a strict Zod schema (unknown fields such as an `org_id` refused), a description written for the model (when to use it, and when another tool is better), and recoverable errors ("No supplier is called 'X'. Your suppliers are: …"). Every destructive tool asks the person to confirm by typing a word.

## Core requirements

| Requirement | Where |
| --- | --- |
| Remote server, good tools | 27 tools above; `test/distribution.test.ts` checks titles, annotations, names and descriptions |
| Sign-in, many companies, roles | Better Auth + D1, organization plugin; manager/staff checks in every tool |
| Tenant isolation everywhere | Forced RLS; tenant-scoped KV keys, Durable Object names and Workflow envelopes; `test/cross-tenant.test.ts` (two different businesses, overlapping PO numbers, every tool and the database itself) and the live check on staging (`npm run smoke:tenants`) |
| Business data, 3NF | `db/migrations/0002_inventory.sql` |
| Screens chosen from intent | 4 widgets built from the shared widget library; `test/screens.test.ts` |
| Safe against attack | `SECURITY.md`: 12 ranked risks, each with a fix and a test; injection test on supplier terms and PO notes |
| Proven and observable | unit and integration tests, 25-prompt eval, structured logs, spans and traces (`OBSERVABILITY.md`) |
| Production | staging and production, CI with approval, gradual release with automatic rollback (`RELEASE.md`) |
| A price | below, and in CLIENT.md |

## The extras, and why

**1. Purchase-order approval with waiting (Cloudflare Workflows).**
- *The need:* a small distributor's owner wants every purchase signed off before money is committed, and the person who ordered wants to know it happened; in practice orders sit unapproved, and late deliveries are noticed only when the shelf is empty.
- *Why something simpler isn't enough:* a status column alone can't remind anyone or notice that a delivery is late; a cron job polling every order would wake for nothing and mix every company's orders in one loop. A Workflow per PO waits for days at no cost, reminds on schedule, expires an order nobody approves after three reminders, sends the approved order, then follows the delivery; and right before sending it re-checks that the approver is still a manager.
- *What it costs:* Workflows are included in Workers Paid (my $5 a month account fee); a PO's run is a handful of short steps, effectively free at this volume.

**2. A purchase-order draft over several messages (Durable Objects).**
- *The need:* staff build orders while walking the shelves, a few items at a time ("add 20 cooking oil… and 10 ghee"), often across chats or apps, and a double tap mustn't create two orders.
- *Why something simpler isn't enough:* tool calls are stateless and a chat's memory isn't the company's record; KV could lose an update when two messages land at once. A Durable Object per user per company handles one message at a time, keeps the draft for 3 days, and hands it out under a lock on submit.
- *What it costs:* one object per active user; requests and storage are pennies a month at this size (Durable Objects are on Workers Paid).

**Extras left out, and why:**
- Reference data and prompts: the catalogue and suppliers are already reachable by tools; no client asked.
- Company sign-in (SSO): small distributors have no identity provider.
- Enterprise tier: no client needs a dedicated database yet (the tenant router is kept ready).
- Search by meaning: no documents to search; suppliers' terms are short.
- KV beyond the settings cache: data is small and must be current.
- Know-how skill (weekly reorder review): the reorder form and dashboard already cover it; a skill would need a fallback for apps that don't support Skills yet.
- Bulk import (Queues): first clients enter a dozen products; an import can come when a client with thousands of SKUs signs.
- Tasks and Events: nothing runs long enough to need Tasks, and no client system subscribes to events yet.
- Self-serve billing and directory listing: the first clients are found and invoiced directly (see the price).

**Fallbacks:** the product uses no extension a client might lack. Confirmations use form elicitation where the app supports it and a two-call typed confirmation where it doesn't; every screen's tool also returns the same information as text, for apps without widgets.

## What testing found (and fixed)

- **Two people ordering at the same moment** both took the same next PO number; the database refused the second (unique per company) and the person saw "try again". Two staff ordering at once is normal, so PO numbering now takes turns per company (a lock held only for that transaction); a test creates 4 orders at once and checks 4 different numbers.
- **The approval Workflow tried to edit a timeline entry** the database role isn't allowed to edit (the timeline is append-only by design), which would have rolled back the "sent" step; entries are now written once, complete.
- **Cancelling an already-cancelled order** asked the manager to type the order number before saying it couldn't be done; it now says so at once.
- **`update_product` and `reject_purchase_order`** were marked destructive but didn't confirm; both now ask first (a test checks every destructive tool asks).
- The first sample data ran most products down to zero; it now restocks like a real shop and ends at chosen levels (some low, one out).

## Evaluation

**Automated** (`npm run evals`, Claude Sonnet 5.5 through the MCP connector, on staging, 25 prompts from a stockroom worker and a manager): _(results)_

**Manual, on production** (TEST-PLAN.md, Claude and ChatGPT): _(results)_

## Setting up a new client

1. Create their company: the owner signs up at the connector's sign-in page (they become its manager) and invites staff with `invite_member`.
2. Load their catalogue: `add_supplier` and `add_product` in the chat (or, for a long list, the owner sends a spreadsheet and I load it with a script as the database owner).
3. Record opening stock: a count per product (`record_stock_change`, kind count).
4. Set their reminders: `update_company_settings` (approval reminder hours, delivery grace days).
5. Each person adds the connector in Claude or ChatGPT: **Settings → Connectors → Add custom connector** → `https://learn-mcp-step-21.zeeshan080.workers.dev/mcp`, signs in and chooses the company.

## Known limits

- A purchase order is **marked** as sent; emailing it to the supplier is outside this build.
- One currency per company; no unit conversion (a carton isn't split into pieces).
- Stock is per location; no bins or batches, no expiry dates.
- The dashboard is limited to the panel library (by design).

## Three-minute demo script

1. **(0:00)** "This is a grocery distributor's stockroom, run from ChatGPT." Ask *What are we running low on?* → the stock table.
2. **(0:30)** *What should we reorder?* → the reorder form; create a PO for one supplier from it.
3. **(1:00)** Switch to Claude, as the manager: *What needs my attention today?* → the dashboard with the pending PO and the overdue delivery.
4. **(1:30)** *Approve PO-10xx* → the confirmation; then *Where is PO-10xx?* → the PO card, now sent, with its expected date.
5. **(2:00)** *The delivery for PO-1002 just arrived* → stock goes up, the order completes.
6. **(2:30)** Close: the same server, another company: different data, same PO numbers, nothing shared.

## Price

**Costs behind it:** Cloudflare Workers Paid is $5 a month for the whole account, and each extra company adds only usage (a few cents a month at a small shop's volume). The database (Neon) is free up to its limits; a paid Neon plan (about $19 a month) comes once there are several paying clients. The AI itself costs Stockroom nothing: each client uses their own Claude or ChatGPT plan.

**Suggested price:** **PKR 9,999 a month per company** (about $35), for up to 10 people, plus a **one-time setup of PKR 25,000** (loading their products and suppliers, the opening count, and training staff in their AI app). Why: a stock-out of a fast seller costs a distributor more than this in a week; the subscription is under a part-time clerk's daily wage for the month; and the running cost per company is a fraction of a dollar, so even the first client pays for the shared costs. _(Adjust after the client conversation in CLIENT.md.)_

## Sell the work, not the software

_(After reading [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/) and the three pages after it: in your own words, which service you would sell first, to whom, and at what price per result.)_

## Reflection

_(three lines in my own words: Learned, Hard, Next on my own)_
