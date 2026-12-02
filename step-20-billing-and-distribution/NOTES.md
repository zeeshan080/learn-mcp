# Step 20 notes: plans, usage limits, Stripe billing and distribution

**Live MCP server (production):** https://learn-mcp-step-20.zeeshan080.workers.dev/mcp
Staging (used by CI): https://learn-mcp-step-20-staging.zeeshan080.workers.dev/mcp

## What I built

Stockroom now has plans, checks them on every call, and takes payment on Stripe's page (test mode only). Book lessons 17.9 and 20.15: the value and the check stay on the server, and payment happens outside the AI.

### Plans (in Neon, `plans`)

| Plan | Price | Units a month | Includes |
| --- | --- | --- | --- |
| Free | $0 | 500 | reading, search, dashboards, orders |
| Pro | $29 | 5,000 | + year-end reports, bulk imports |
| Team | $99 | 25,000 | + the same, for bigger companies |

A **unit** is one tool call. A year-end report costs 50 units per year it covers (it reads a whole year of orders), an import 1 unit per 10 rows (at least 5). `get_my_plan` and `upgrade_plan` cost nothing, so a company at its limit can still see its plan and upgrade.

**Why these limits cover my costs.** A tool call is one Worker request plus one or two database transactions: about $0.0000003 of Workers requests and well under a millisecond of billed CPU, and the Neon queries are small. Even a Team company using all 25,000 units costs Cloudflare and Neon a few cents a month, on top of the fixed costs: Workers Paid ($5 a month for my whole account) and Neon (free tier today; a paid Neon plan from about $19 a month once there are real customers). One Pro customer at $29 covers the fixed costs; the Free plan's 500 units keep a free company's cost near zero while it tries the product. What a model costs is paid by the customer's own Claude or ChatGPT plan, not by Stockroom (a connector-native app needs no model subscription of its own).

### The check on every call (`src/billing.ts`, called from the wrapper in `src/security.ts`)

- Before any tool runs, the server checks the company's plan (does it include this tool's feature?) and takes the units from **this month's allowance in the company's Durable Object** (`org:<orgId>`). The object handles calls one at a time, so twenty calls at once can't all see "room left" (tested: exactly 10 of 20 pass when 10 units are left).
- At the limit: `402 Plan limit reached: your company has used 500 of the 500 units in its Free plan this month. The allowance resets on 2027-01-01.` plus, **for an admin**, a link that opens Stripe Checkout outside the chat; a member is told to ask an admin.
- Units are given back when a call fails or only asks for a confirmation, so refusals and mistakes cost nothing.
- **Queued work checks the plan again when it runs**: an import batch and the report Workflow (at its start and before publishing) stop with a clear reason if the company's plan no longer includes them.
- A big job asks to **confirm its cost** first (form elicitation, or the two-call fallback): "This uses 50 of the 4,950 units left in your company's Pro plan this month. Type SPEND to confirm."

### Payment outside the chat

- `upgrade_plan` (admins only) answers with a **URL-mode elicitation** that opens Stripe Checkout when the app supports it, or the same link as text otherwise. The `get_my_plan` widget's "Upgrade on Stripe" buttons use `app.openLink`, so the page opens in the browser. No card field exists anywhere in the chat, the server or the widgets.
- The link is **signed** (HMAC), lasts 30 minutes and is bound to one company, user and plan. Opening it re-checks that the person is still an admin, creates the Checkout session **on the server**, and records it against the company in `billing_checkouts`. It can only *start* a checkout.
- **Stripe's signed webhook is the only thing that changes a plan.** It finds the company from our own `billing_checkouts` record (by session ID) or `company_plans` (by subscription ID), never from Stripe metadata. Each event is stored once (`stripe_events`); an event older than the last one applied is ignored; live-mode events and bad or old signatures are refused. The plan comes from what the company asked for in our record, not from the event.
- `npm run stripe:setup -- <env>` creates the products and prices (by lookup key), the webhook endpoint for that environment, and the two Stripe secrets. The server refuses a Stripe **live** key.

## Billing tests (`test/billing.test.ts`, 17 tests)

All pass: a member can't upgrade (the tool and a link made out to them are both refused, and Stripe is never called); a webhook for A's session can't change B's plan even with B in its metadata; the same event twice changes the plan once; an older event after a newer one is ignored; 20 concurrent calls with 10 units left let exactly 10 through; a cancellation while an import is queued stops it ("the company's plan no longer includes imports"); bad, old and live-mode signatures are refused; links expire and can't be tampered with; one company's usage never counts against another's; the cost confirmation costs nothing until confirmed; and the plan copy expires after 10 minutes (see below). Plus `test/distribution.test.ts`: every one of the 34 tools has a title, read/write annotations and a valid name. **222 tests** in total.

## On staging and production

- Deployed 2 December 2026. `stripe:setup` created the Pro and Team prices and one webhook endpoint per environment in my Stripe test account.
- On staging: cross-tenant check **6 of 6**, evals **52 of 52** ($0.47), including the two new billing prompts (`get_my_plan`, `upgrade_plan`).
- Manual test on production, in both apps (screenshots in this folder):
  - `chatgpt.png`: ChatGPT, the plan card on Free, and a year-end report refused on Free ("402 Not included") with an upgrade link.
  - `chatgpt_2.png`: ChatGPT, **the usage limit reached** ("10 of 10 units used", the call blocked).
  - `payment.png` and `payment_1.png`: **Stripe's Checkout page** in test mode (Sandbox), with the test card 4242 4242 4242 4242. My email and name are blanked out in the first.
  - `chatgpt_3.png`: ChatGPT, **get_my_plan after the upgrade**: Team, 10 of 25,000 units used.
  - `claude.png`: Claude (BigMart), the year-end report running after the upgrade, then **get_my_plan on Pro**: 55 of 5,000 units used.
  - In the database: both companies' `checkout.session.completed` events arrived, were verified and **applied**; BigMart is on Pro and my company on Team.
- To show the limit without hundreds of calls, I set production's Free plan to **10 units** for the test (with approval), and back to 500 afterwards.

### What the manual test found, and the fix

When I put the Free plan back to 500, a company's meter kept **its old copy** (10 units): `chatgpt_1.png` shows it exactly, with the plan card saying "Free, 500 units a month" (Neon) and the bar saying "4 of 10 units used" (the Durable Object's copy). The copy only refreshed when a Stripe event arrived, so a change to the plan catalogue (or a support correction) would never reach a company that didn't pay or cancel. **Fix:** the copy now expires after 10 minutes and is re-read from Neon; a Stripe event still updates it at once. A new test covers it, and it went out as a gradual release (10%, then 100%).

### Other things I noticed

- Stripe showed the prices in **Pakistani rupees** (PKR 8,334.51 for Pro, PKR 28,452.29 for Team): Stripe converts the $29 and $99 prices to the buyer's local currency on its page. The plan and the webhook don't change.
- ChatGPT, after being blocked at the limit, showed the orders from its earlier answer and said they might be out of date, instead of pretending it had looked again.

## Distribution

[DISTRIBUTION.md](DISTRIBUTION.md): the Claude and ChatGPT directory checklists (checked against this server), the choice of a public listing over custom connectors, a privacy policy and terms (drafts), the reviewer test-account plan, the screenshots each directory needs, and what's still missing (our own domain and website, an icon, two widget layout fixes, OpenAI verification and a demo video).

## Reflection

_(three lines in my own words: Learned, Hard, Next on my own)_
