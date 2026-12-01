# Step 15: Events — my notes

**Live MCP URL:** https://learn-mcp-step-15.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "My server tells a company's apps when an order is placed or the monthly target is reached, by polling or a signed webhook, never to another company, and stops telling anyone who loses access.")_

**Defence video (Milestone 4):** _(link to add after recording)_

## Client support (checked 1 December 2026)

Events (`io.modelcontextprotocol/events`) is a Beta extension with three delivery modes: poll, push and webhook.

| Client | Status (client matrix, November 2026) |
| --- | --- |
| Claude (claude.ai, Claude Desktop) | No Events support yet |
| ChatGPT | Webhook only (partial) |
| MCP Inspector | Can send `events/list`, `events/poll`, `events/subscribe` and `events/unsubscribe` by hand |

Apps without Events use **`list_recent_events`**, which returns the same events on request.

## What I built

Our MCP toolkit has no Events support, so the `events/*` methods are handled in `src/events.ts`, in `serveMcp()` after the token is verified and the tenant resolved (like the Tasks methods in step 14). `server/discover` advertises the extension.

| Event | Payload (minimal: enough to act on, no personal details) | Who may subscribe |
| --- | --- | --- |
| `order.created` | `order_ref`, `customer`, `total`, `date` | any member; optional filter `min_total` |
| `sales.threshold_reached` | `month`, `total`, `threshold` | **admins only** (company targets) |

The threshold is the company's **monthly sales target from the playbook** (step 10). It fires **once per month per company**: its event ID is `threshold-YYYY-MM`, unique in the event log, and the company's object also remembers the last month sent.

### How an event travels

1. `create_order` (and `submit_draft`, which places a draft) saves the order, then puts an **emit** message on the new **`events` queue** and answers at once, so a slow subscriber never delays an order.
2. The queue consumer appends the event to the company's **`events` table** (migration 0014, forced row-level security). The event ID is **unique per company**, so a message delivered twice by the queue (at-least-once) is stored once. It then checks the monthly threshold, and queues one **deliver** message per matching webhook subscription **in the same company**.
3. Each delivery re-checks the subscriber's rights, then POSTs the signed event. The queue retries a failed delivery (10, 20, 40 seconds) and dead-letters it after 3 retries.

### Delivery modes

| Mode | What I did |
| --- | --- |
| **Poll** (`events/poll`) | No server state per client: the **cursor** is the event's `seq` in the log. `cursor: null` means "from now"; `maxEvents`, `hasMore`, `maxAgeMs` (with `truncated`) and `nextPollMs: 30000` follow the spec |
| **Webhook** (`events/subscribe`, `events/unsubscribe`) | What ChatGPT supports. Subscriptions live in the subscriber's **UserState Durable Object** (step 11), and the company's own object (`org:<orgId>`) keeps the list of who subscribed, so an event fans out only within the company |
| **Push** (`events/stream`) | **Not offered** (answered with `Unsupported`): it needs one connection held open per subscription, which is costly and fragile on Workers, and the spec makes no mode mandatory |

### Webhook safety (from the spec's threat model)

- **https only**, no credentials in the URL, and no host that names a private or local address (`localhost`, `10.x`, `127.x`, `192.168.x`, `169.254.x`, `fc00::/7` and so on), checked at subscribe time **and at every delivery**. Redirects are never followed. (Workers can't pin a resolved IP, so the hostname check plus Cloudflare's network, which doesn't reach private ranges, is the protection.)
- The **client supplies the signing secret** (`whsec_` plus base64 of 24 to 64 bytes); other values are rejected.
- **Verification handshake** before the first delivery to a URL: a signed one-time challenge that the endpoint must echo, compared in constant time. This stops anyone from pointing deliveries at someone else's URL (anti-flooding).
- Every delivery is **signed with Standard Webhooks** (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,…`, `X-MCP-Subscription-Id`). The `webhook-id` stays the same across retries, so the receiver can drop duplicates.
- **TTL:** at most a day (default an hour); refresh by subscribing again. The subscription id is derived from (company + user, URL, event, arguments), so another person can't refresh, replace or cancel it.
- Errors report only a category (`timeout`, `http_4xx` and so on), never the endpoint's response.

## Authority at delivery time

Before every webhook delivery, the server re-reads the subscriber's membership and role. If they were **removed** from the company, or **demoted** from admin for `sales.threshold_reached`, it sends a signed **`terminated`** envelope instead of the event and deletes the subscription. Both cases are tested.

## From an event to action (tasks and widgets)

An event is information, not an instruction (the spec: "receipt is not authorization"). A typical flow:

1. `sales.threshold_reached` arrives for `2026-07` (by webhook, poll, or `list_recent_events`).
2. The AI tells the manager "July reached its 600,000 target" and offers next steps.
3. On "yes", it calls **`generate_sales_report`** for 2026 (a **task**, step 14) or **`get_sales_summary`** (the **sales chart** widget, step 9). Both are ordinary tool calls, with the user's own rights checked again.

The `list_recent_events` description suggests exactly this, so models without Events support follow the same flow.

## Tests (`test/events.test.ts`)

- `server/discover` lists Events; `events/list` describes both types (poll and webhook).
- `create_order` → one `order.created` with exactly the four payload fields, read by polling from "now"; not returned again after the cursor.
- **A duplicate delivery is stored once.**
- The `min_total` filter; **the threshold fires once per month**; members are refused threshold events (`Forbidden`), and `list_recent_events` hides them from members.
- **One company never sees another company's events**: polling and `list_recent_events` from a shared and a dedicated company, and a webhook subscriber in another company receives nothing.
- Webhooks: http, private hosts, bad secrets and a failed handshake are rejected; a real subscription receives a delivery whose **signature verifies**; a refresh keeps the same id; unsubscribe works once.
- **Removed member** → `terminated`, subscription gone; **demoted admin** → `terminated`, and members can't subscribe to threshold events.
- The `Mcp-Name` header must match (400, `HeaderMismatch`); push answers `Unsupported`.

## Behaviour in each client

Tested live on 1 December 2026 with "Set my company playbook monthly sales target to 1000.", "Create an order for Karachi Foods: 2 Saffron 1g." and "Show my recent events." Neither app receives Events natively (Claude has no support; ChatGPT's webhook support isn't something a user can switch on), so both used the **`list_recent_events` fallback**. Real poll and webhook delivery are proven by the tests.

| | Claude (claude.ai, as BigMart, dedicated tier) | ChatGPT (as my company, shared tier) |
| --- | --- | --- |
| Order | SO-1180, 2 × Saffron 1g, 1,900 | SO-1180, the same |
| Events listed | `sales.threshold_reached` (December: 1,900 against the 1,000 target) and `order.created` (SO-1180, Karachi Foods, 1,900) (`claude.png`) | The same two, shown in Pakistan time (`chatgpt.png`) |
| Event → action | **Offered** to generate a sales report or show the sales chart, without doing it unasked | Listed the events |

**Checked in the live databases afterwards:** each company has exactly its own two events (`order-created-SO-1180` and `threshold-2026-12`): my company's in the shared database, BigMart's in its dedicated one. Both companies have an order SO-1180, because each numbers its own orders.

## How to run

```bash
cd step-15-events
npm install
npm test
npm run dev
```

## What this step taught me

- Emitting through a queue keeps the order fast; storing events with a unique ID makes duplicates harmless.
- A webhook is the server calling out to the internet, so it needs its own defences: https, a handshake, signatures, and no private addresses.
- _(add your own)_
