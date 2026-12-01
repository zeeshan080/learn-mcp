/**
 * UserState: one Durable Object per signed-in user, per company (step 11).
 *
 * A Durable Object is a single named object with its own storage. Every request for the same
 * name reaches the same object, and it handles them one at a time, so its reads and writes
 * are strongly consistent (unlike KV, which can be a minute stale). It holds two small things
 * that don't belong in the business database:
 *
 *   - the user's DRAFT ORDER, built over several messages, until submit_draft saves it to Neon
 *   - the user's RATE-LIMIT window: the times of their recent write-tool calls
 *
 * The object is named `org:<orgId>:user:<userId>` by tenantObjectName(), from the VERIFIED
 * tenant context, never from tool input (see userState() below). It's not a database: the
 * order itself is only ever written to Neon.
 *
 * The /mcp handler stays stateless (createMcpHandler builds a fresh server per request). That
 * differs from the old McpAgent pattern, which kept one Durable Object per MCP session: here the
 * object belongs to a USER, so a draft survives a new chat, another app or a reconnect.
 */
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const DRAFT_MAX_LINES = 20;
export const DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // an untouched draft is cleared after a day
export const WRITE_LIMIT = 20; // write-tool calls...
export const WRITE_WINDOW_MS = 60 * 1000; // ...per user per minute
const SUBMIT_LOCK_MS = 60 * 1000; // how long one submit_draft holds the draft

// Types (not interfaces) so they can be returned as structuredContent, which must be plain objects.
export type DraftLine = { product: string; quantity: number };
export type Draft = { customer: string | null; items: DraftLine[]; updated_at: string };

type Stored = { customer: string | null; items: DraftLine[]; updatedAt: number; submitLock?: { token: string; until: number } };

export type RateResult = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };
export type BeginSubmit = { ok: true; token: string; customer: string; items: DraftLine[] } | { ok: false; reason: string };

const DRAFT = "draft";
const WRITES = "writes";

export class UserState extends DurableObject<Env> {
  // ---- Rate limit: a sliding window of the last minute's write calls ----

  /** Records one write call if the user is under the limit. Exact, because calls run one at a time. */
  async takeWrite(now = Date.now()): Promise<RateResult> {
    const recent = ((await this.ctx.storage.get<number[]>(WRITES)) ?? []).filter((t) => t > now - WRITE_WINDOW_MS);
    if (recent.length >= WRITE_LIMIT) {
      const oldest = recent[0]!;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((oldest + WRITE_WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put(WRITES, recent);
    return { allowed: true, remaining: WRITE_LIMIT - recent.length };
  }

  // ---- Draft order ----

  async getDraft(): Promise<Draft | null> {
    const draft = await this.ctx.storage.get<Stored>(DRAFT);
    return draft ? toDraft(draft) : null;
  }

  /**
   * Sets the customer and/or adds lines (adding to a product already in the draft increases its
   * quantity), and removes the products named in `remove`. Names arrive already checked against
   * the company's own customers and products, in their exact spelling.
   */
  async updateDraft(change: { customer?: string; add?: DraftLine[]; remove?: string[] }): Promise<{ ok: true; draft: Draft } | { ok: false; reason: string }> {
    const now = Date.now();
    const current: Stored = (await this.ctx.storage.get<Stored>(DRAFT)) ?? { customer: null, items: [], updatedAt: now };
    if (current.submitLock && current.submitLock.until > now) return { ok: false, reason: "This draft is being submitted right now. Check view_draft in a moment." };

    const items = current.items.map((line) => ({ ...line }));
    for (const name of change.remove ?? []) {
      const at = items.findIndex((line) => line.product.toLowerCase() === name.toLowerCase());
      if (at >= 0) items.splice(at, 1);
    }
    for (const line of change.add ?? []) {
      const existing = items.find((item) => item.product === line.product);
      if (existing) existing.quantity += line.quantity;
      else items.push({ ...line });
    }
    if (items.length > DRAFT_MAX_LINES) return { ok: false, reason: `A draft can have at most ${DRAFT_MAX_LINES} products. Submit or remove some first.` };
    if (items.some((line) => line.quantity > 10_000)) return { ok: false, reason: "A line can have at most 10,000 units." };

    const next: Stored = { customer: change.customer ?? current.customer, items, updatedAt: now };
    await this.ctx.storage.put(DRAFT, next);
    // Wake up in a day to clear the draft if nobody touches it again. setAlarm replaces any
    // earlier alarm, so each change pushes the clean-up back.
    await this.ctx.storage.setAlarm(now + DRAFT_MAX_AGE_MS);
    return { ok: true, draft: toDraft(next) };
  }

  async clearDraft(): Promise<boolean> {
    const existed = (await this.ctx.storage.get<Stored>(DRAFT)) !== undefined;
    await this.ctx.storage.delete(DRAFT);
    await this.ctx.storage.deleteAlarm();
    return existed;
  }

  /**
   * Step 1 of submit_draft: hands out the draft under a short lock, so a second submit (a
   * double click, a retry) can't create a second order while the first is still saving.
   */
  async beginSubmit(now = Date.now()): Promise<BeginSubmit> {
    const draft = await this.ctx.storage.get<Stored>(DRAFT);
    if (!draft || draft.items.length === 0) return { ok: false, reason: "Your draft is empty. Add products with add_to_draft first." };
    if (!draft.customer) return { ok: false, reason: "Your draft has no customer yet. Set one with add_to_draft." };
    if (draft.submitLock && draft.submitLock.until > now) return { ok: false, reason: "This draft is already being submitted. Check view_draft or list_orders in a moment." };
    const token = crypto.randomUUID();
    await this.ctx.storage.put(DRAFT, { ...draft, submitLock: { token, until: now + SUBMIT_LOCK_MS } });
    return { ok: true, token, customer: draft.customer, items: draft.items };
  }

  /** Step 2 of submit_draft: the order was saved (clear the draft) or wasn't (keep it, unlock). */
  async finishSubmit(token: string, saved: boolean): Promise<void> {
    const draft = await this.ctx.storage.get<Stored>(DRAFT);
    if (!draft || draft.submitLock?.token !== token) return; // not our lock any more
    if (saved) {
      await this.ctx.storage.delete(DRAFT);
      await this.ctx.storage.deleteAlarm();
    } else {
      const { submitLock: _released, ...unlocked } = draft;
      await this.ctx.storage.put(DRAFT, unlocked);
    }
  }

  /**
   * Runs when the alarm set in updateDraft fires. Between requests the object sleeps (it's
   * evicted from memory and costs nothing; its storage stays). The alarm wakes it just for this.
   */
  override async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<Stored>(DRAFT);
    if (draft && Date.now() - draft.updatedAt >= DRAFT_MAX_AGE_MS) await this.ctx.storage.delete(DRAFT);
    else if (draft) await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_MAX_AGE_MS);
  }
}

function toDraft(stored: Stored): Draft {
  return { customer: stored.customer, items: stored.items, updated_at: new Date(stored.updatedAt).toISOString() };
}

/**
 * The signed-in user's own object. The name comes ONLY from the tenant context resolved from
 * the verified token (company + user), so the same user ID in two companies gets two objects,
 * and no tool input can point at someone else's.
 */
export function userState(env: Env, ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(ctx)));
}
