/**
 * UserState: one Durable Object per signed-in user, per company (extra: consistent per-user state).
 *
 * A Durable Object is a single named object with its own storage. Every request for the same
 * name reaches the same object, and it handles them one at a time, so what it holds is exact.
 * It keeps two small things that don't belong in the business database:
 *
 *   - the user's PURCHASE-ORDER DRAFT: staff walk the shelves and add items over several
 *     messages ("add 20 cartons of cooking oil", "and 5 of basmati"), possibly across chats
 *     and apps, until submit_po_draft turns it into a real purchase order in Neon;
 *   - the user's RATE LIMITS: the times of their recent write and read calls.
 *
 * The object is named `org:<orgId>:user:<userId>` from the VERIFIED tenant context, never from
 * tool input (see userState() below), so the same person in two companies has two objects and
 * nobody can reach anyone else's. It's not a database: the purchase order itself is only ever
 * written to Neon.
 */
import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const DRAFT_MAX_LINES = 30;
export const DRAFT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000; // an untouched draft is cleared after 3 days
export const WRITE_LIMIT = 20; // write-tool calls per user per minute
export const READ_LIMIT = 120; // read-tool calls per user per minute
export const WINDOW_MS = 60 * 1000;
const SUBMIT_LOCK_MS = 60 * 1000; // how long one submit_po_draft holds the draft

// Types (not interfaces) so they can be returned as structuredContent, which must be plain objects.
/** A line names the product by its exact name and SKU, already checked against the company's own. */
export type DraftLine = { sku: string; product: string; quantity: number };
export type Draft = { supplier: string | null; items: DraftLine[]; note: string | null; updated_at: string };
type Stored = { supplier: string | null; items: DraftLine[]; note: string | null; updatedAt: number; submitLock?: { token: string; until: number } };

export type RateResult = { allowed: true; remaining: number } | { allowed: false; retryAfterSeconds: number };
export type BeginSubmit = { ok: true; token: string; supplier: string; items: DraftLine[]; note: string | null } | { ok: false; reason: string };

const DRAFT = "po-draft";

export class UserState extends DurableObject<Env> {
  // ---- Rate limits: sliding windows of the last minute's calls ----

  private async take(key: string, limit: number, now: number): Promise<RateResult> {
    const recent = ((await this.ctx.storage.get<number[]>(key)) ?? []).filter((t) => t > now - WINDOW_MS);
    if (recent.length >= limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + WINDOW_MS - now) / 1000)) };
    }
    recent.push(now);
    await this.ctx.storage.put(key, recent);
    return { allowed: true, remaining: limit - recent.length };
  }

  /** One write call, if the user is under the limit. Exact, because calls run one at a time. */
  async takeWrite(now = Date.now()): Promise<RateResult> {
    return this.take("writes", WRITE_LIMIT, now);
  }

  async takeRead(now = Date.now()): Promise<RateResult> {
    return this.take("reads", READ_LIMIT, now);
  }

  // ---- The purchase-order draft ----

  async getDraft(): Promise<Draft | null> {
    const draft = await this.ctx.storage.get<Stored>(DRAFT);
    return draft ? toDraft(draft) : null;
  }

  /**
   * Sets the supplier and/or note, adds lines (adding a product already in the draft increases
   * its quantity) and removes the SKUs in `remove`. Names arrive already checked against the
   * company's own suppliers and products, in their exact spelling.
   */
  async updateDraft(change: { supplier?: string; note?: string; add?: DraftLine[]; remove?: string[] }, now = Date.now()): Promise<{ ok: true; draft: Draft } | { ok: false; reason: string }> {
    const current: Stored = (await this.ctx.storage.get<Stored>(DRAFT)) ?? { supplier: null, items: [], note: null, updatedAt: now };
    if (current.submitLock && current.submitLock.until > now) return { ok: false, reason: "This draft is being submitted right now. Check view_po_draft in a moment." };

    const items = current.items.map((line) => ({ ...line }));
    for (const sku of change.remove ?? []) {
      const at = items.findIndex((line) => line.sku === sku);
      if (at >= 0) items.splice(at, 1);
    }
    for (const line of change.add ?? []) {
      const existing = items.find((item) => item.sku === line.sku);
      if (existing) existing.quantity += line.quantity;
      else items.push({ ...line });
    }
    if (items.length > DRAFT_MAX_LINES) return { ok: false, reason: `A draft can have at most ${DRAFT_MAX_LINES} products. Submit it or remove some first.` };
    if (items.some((line) => line.quantity > 100_000)) return { ok: false, reason: "A line can have at most 100,000 units." };

    const next: Stored = { supplier: change.supplier ?? current.supplier, note: change.note ?? current.note, items, updatedAt: now };
    await this.ctx.storage.put(DRAFT, next);
    // Wake up later to clear the draft if nobody touches it again; each change pushes it back.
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
   * Step 1 of submit_po_draft: hands out the draft under a short lock, so a second submit (a
   * double click, a retry) can't create a second purchase order while the first is saving.
   */
  async beginSubmit(now = Date.now()): Promise<BeginSubmit> {
    const draft = await this.ctx.storage.get<Stored>(DRAFT);
    if (!draft || draft.items.length === 0) return { ok: false, reason: "Your draft is empty. Add products with add_to_po_draft first." };
    if (!draft.supplier) return { ok: false, reason: "Your draft has no supplier yet. Set one with add_to_po_draft." };
    if (draft.submitLock && draft.submitLock.until > now) return { ok: false, reason: "This draft is already being submitted. Check list_purchase_orders in a moment." };
    const token = crypto.randomUUID();
    await this.ctx.storage.put(DRAFT, { ...draft, submitLock: { token, until: now + SUBMIT_LOCK_MS } });
    return { ok: true, token, supplier: draft.supplier, items: draft.items, note: draft.note };
  }

  /** Step 2 of submit_po_draft: the order was saved (clear the draft) or wasn't (keep it, unlock). */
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

  /** Clears a draft nobody has touched for DRAFT_MAX_AGE_MS (the object sleeps until then). */
  override async alarm(): Promise<void> {
    const draft = await this.ctx.storage.get<Stored>(DRAFT);
    if (draft && Date.now() - draft.updatedAt >= DRAFT_MAX_AGE_MS) await this.ctx.storage.delete(DRAFT);
    else if (draft) await this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_MAX_AGE_MS);
  }
}

function toDraft(stored: Stored): Draft {
  return { supplier: stored.supplier, items: stored.items, note: stored.note, updated_at: new Date(stored.updatedAt).toISOString() };
}

/**
 * The signed-in user's own object. The name comes ONLY from the tenant context resolved from
 * the verified token (company + user), so no tool input can point at someone else's.
 */
export function userState(env: Env, ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(ctx)));
}
