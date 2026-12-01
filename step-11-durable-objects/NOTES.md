# Step 11: Per-user state with Durable Objects — my notes

**Live MCP URL:** https://learn-mcp-step-11.zeeshan080.workers.dev/mcp

**Done when:** _(write in your own words, e.g. "A rep can build an order over several messages in Claude or ChatGPT, place it once, and no user can make more than 20 changes a minute, all without one user's draft ever reaching anyone else.")_

## What I built

A `UserState` **Durable Object** (`src/user-state.ts`), one per signed-in user **per company**, defined and bound in the same Worker that serves `/mcp`. It holds two small things that don't belong in the business database:

| State | What it does |
| --- | --- |
| **Draft order** | A customer and up to 20 products, built over several messages. Kept for a day after its last change |
| **Write rate limit** | The times of the user's write calls in the last minute: at most **20 per minute** |

Four new tools:

| Tool | Kind | What it does |
| --- | --- | --- |
| `add_to_draft` | write | Set the customer, add products (adding again increases the quantity) or remove products. Names are checked against **this company's** customers and products as they're added, and stored in their exact spelling |
| `view_draft` | read-only | Shows the draft |
| `clear_draft` | write, destructive | Throws the draft away |
| `submit_draft` | write | Places the order in Neon with the same `createOrder` logic as `create_order`, then clears the draft |

## Why a Durable Object

- **Consistent:** every request for one name reaches the same object, which handles them **one at a time**. Two messages can't both read an old draft and overwrite each other, and the rate-limit count is exact. KV can be up to a minute stale, which is fine for settings but not for this.
- **Small and per key:** a draft and a counter, not business records. The order itself is only ever written to Neon.
- **Sleeps when idle:** between requests the object is evicted from memory and costs nothing; its storage stays. An **alarm** wakes it 24 hours after the last change to delete a forgotten draft (each change pushes the alarm back).
- **The `/mcp` handler stays stateless** (`createMcpHandler` builds a fresh server per request). The old `McpAgent` pattern kept one Durable Object per MCP **session**; here the object belongs to a **user**, so a draft survives a new chat, a reconnect or switching apps.

## Tenant isolation

- The object's name is `org:<orgId>:user:<userId>`, built by `tenantObjectName()` from the tenant context resolved from the **verified token**, in `userState(env, ctx)`. No tool takes a company, user or object name (inputs are strict, so extra fields are rejected).
- The **same user ID in two companies** gets **two different objects**, so a draft started in one company can never be submitted in another (tested).
- Membership is checked before any tool runs, so a **removed** user can't reach their old draft. It's deleted by the alarm a day later.
- `submit_draft` writes through `forTenant()`, so row-level security and the tenant router (shared or dedicated database) apply exactly as for `create_order`.

## Getting the details right

- **No double orders:** `submit_draft` first takes the draft under a 60-second lock (`beginSubmit`), saves the order, and only then clears the draft (`finishSubmit`). A second submit at the same moment (a double click, a retry) is refused with "already being submitted". Tested with two submits at once: exactly one order.
- **Nothing lost on failure:** if saving fails, the draft is kept and unlocked, so it can be fixed and submitted again (tested).
- **Rate limit on every write tool:** `writeGuard()` takes one call from the user's limit before any tool that changes something runs. Over the limit, the reply is a recoverable error: *"429 Too many changes: you can make at most 20 changes a minute. Nothing was changed. Try again in N seconds."* Reads are never limited. A test lists every tool marked `readOnlyHint: false` and checks each one is limited, so a write tool added later can't skip it.
- **Known limit:** if the Worker crashed after saving the order but before clearing the draft, the lock would expire after a minute and the draft could be submitted again. Making that impossible would need an idempotency key stored with the order in Neon.

## Infrastructure note

This step hit Cloudflare's free-plan limit of **10 Hyperdrive configurations** (each step uses two: the shared database and the dedicated one). I upgraded to **Workers Paid** ($5/month, limit 100) rather than break the one-branch-per-step rule.

## Behaviour in each client

Tested live on 1 December 2026, with the same four messages in each app ("Start a draft order for Karachi Foods.", "Add 5 Saffron 1g to my draft.", "Also add 2 Basmati Rice 5kg.", "Actually add 3 more saffron, and show me the draft."), then "Submit my draft."

| | Claude (claude.ai, as BigMart, dedicated tier) | ChatGPT (as my company, shared tier) |
| --- | --- | --- |
| Draft over several messages | ✅ Each message called `add_to_draft`; the draft ended as 8 × Saffron 1g and 2 × Basmati Rice 5kg (`claude.png`, `claude_1.png`) | ✅ The same result (`chatgpt.png`, `chatgpt_1.png`) |
| Submit | ✅ `submit_draft` placed **SO-1180** (total 10,500) and cleared the draft | ✅ Placed **SO-1180** (total 10,500) |
| Rate limit | ✅ Asked to call `clear_draft` 22 times: calls 1–20 succeeded, 21 and 22 returned "429 Too many changes … Try again in 40 / 38 seconds" (`claude_2.png`) | Not shown: asked to call `clear_draft` 22 times (twice, the second time explaining it was a rate-limit test), ChatGPT didn't repeat the call that many times, so it never reached the limit. The limit is enforced by the server for every client; it's shown in Claude and covered by the tests in `test/user-state.test.ts` |

Both companies got **SO-1180**: each numbers its own orders in its own data (BigMart's on its own database), so the same number in two companies is expected.

`cloudflare_object.png` shows the deployed Worker in the Cloudflare dashboard with its bindings (my account name hidden).

## How to run

```bash
cd step-11-durable-objects
npm install
npm test
npm run dev
```

## What this step taught me

- State that must be exact (a draft, a counter) needs one place that handles requests one at a time.
- Saving and clearing must be ordered with care: clear only after the save, and lock against a double submit.
- _(add your own)_
