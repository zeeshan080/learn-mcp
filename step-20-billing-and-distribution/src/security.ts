/**
 * Security hardening (step 16): confirmations for destructive tools, per-tool scopes, a read
 * rate limit, structured logs and the audit log. See SECURITY.md for the threat model.
 */
import { acceptedContent, createRequestStateCodec, inputRequired, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { forTenant } from "./tenant-db";
import { userState } from "./user-state";
import { meterCall, refundUnits } from "./billing";

// ---- 1. Confirming destructive actions ----

const CONFIRM_TTL_SECONDS = 300; // five minutes to confirm

/** What a confirmation is sealed over: the tool and a hash of its exact arguments. */
type ConfirmationPayload = { tool: string; args: string };

/**
 * The HMAC codec for this request. Its `bind` ties every sealed state to THIS company and
 * THIS user: a state minted for someone else fails verification ("bind"). The key is a
 * Wrangler secret (CONFIRM_HMAC_KEY), never in code.
 */
export function confirmationCodec(ctx: TenantContext) {
  return createRequestStateCodec<ConfirmationPayload>({
    key: env.CONFIRM_HMAC_KEY,
    ttlSeconds: CONFIRM_TTL_SECONDS,
    bind: () => `${ctx.orgId}\u0000${ctx.userId}`,
  });
}

/** Canonical JSON (sorted keys) of the arguments WITHOUT the confirmation, then SHA-256. */
async function argsHash(args: Record<string, unknown>): Promise<string> {
  const { confirmation: _ignored, ...rest } = args;
  const canonical = (v: unknown): string =>
    Array.isArray(v) ? `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`
    : JSON.stringify(v ?? null);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(rest)));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The optional field destructive tools accept for the two-call fallback. */
export const confirmationField = z
  .object({
    token: z.string().min(10).max(2000).describe("The confirmation_token from the previous call."),
    typed: z.string().trim().min(1).max(100).describe("Exactly what the user typed to confirm."),
  })
  .strict()
  .optional()
  .describe("Only when a previous call asked for confirmation: the token it returned and what the user typed.");

const typedSchema = z.object({ typed: z.string().trim().max(100) });

export type ConfirmOutcome = { confirmed: true } | { confirmed: false; result: Record<string, unknown> };

/**
 * Asks the user to confirm a destructive action, or checks their answer.
 *
 *   - Apps that support elicitation get an input_required result: a form that says exactly
 *     what will happen and asks the user to type `word`, plus a sealed requestState. The seam
 *     (requestState.verify) has already refused a tampered, expired or other-user state before
 *     the tool runs; here we also check it was minted for THIS tool with THESE arguments.
 *   - Other apps get the two-call fallback: a summary and a sealed confirmation_token; the
 *     second call must send the token back with what the user typed.
 *
 * Never asks for passwords, tokens or payment details: only the confirmation word.
 */
export async function confirmDestructive(
  ctx: TenantContext,
  extra: ServerContext,
  tool: string,
  args: Record<string, unknown>,
  what: { summary: string; word: string; undoable?: boolean },
): Promise<ConfirmOutcome> {
  const codec = confirmationCodec(ctx);
  const hash = await argsHash(args);
  const refuse = (text: string): ConfirmOutcome => ({ confirmed: false, result: { content: [{ type: "text", text }], isError: true } });

  // (a) Retry after the elicitation form: the state is already verified (MAC, expiry, binding).
  const state = await extra.mcpReq.requestState<ConfirmationPayload>();
  if (state && typeof state === "object") {
    if (state.tool !== tool || state.args !== hash) return refuse("Not done: the confirmation was for a different action or different details. Nothing was changed.");
    const answer = acceptedContent(extra.mcpReq.inputResponses, "confirm", typedSchema);
    if (!answer) return refuse("Not done: the confirmation was cancelled. Nothing was changed.");
    if (answer.typed !== what.word) return refuse(`Not done: you typed "${answer.typed.slice(0, 40)}", not ${what.word}. Nothing was changed.`);
    return { confirmed: true };
  }

  // (b) The two-call fallback: the token from the first call, sent back with the typed word.
  const fallback = args.confirmation as { token: string; typed: string } | undefined;
  if (fallback) {
    let payload: ConfirmationPayload;
    try {
      payload = await codec.verify(fallback.token, extra);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid";
      return refuse(
        reason === "expired" ? "Not done: the confirmation expired (5 minutes). Ask again. Nothing was changed."
        : reason === "bind" ? "Not done: that confirmation was issued to someone else. Nothing was changed."
        : "Not done: the confirmation token is not valid. Nothing was changed.",
      );
    }
    if (payload.tool !== tool || payload.args !== hash) return refuse("Not done: the confirmation was for a different action or different details. Nothing was changed.");
    if (fallback.typed !== what.word) return refuse(`Not done: the user must type exactly ${what.word}. Nothing was changed.`);
    return { confirmed: true };
  }

  // (c) First call: ask.
  const token = await codec.mint({ tool, args: hash }, extra);
  const message = `${what.summary}${what.undoable ? "" : " This can't be undone."} Type ${what.word} to confirm.`;
  // Does this request's client declare form elicitation? (2026-07-28: per-request capabilities.)
  const envelope = (extra.mcpReq.envelope ?? {}) as Record<string, { elicitation?: unknown } | undefined>;
  if (envelope["io.modelcontextprotocol/clientCapabilities"]?.elicitation) {
    return {
      confirmed: false,
      result: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message,
            requestedSchema: z.object({ typed: z.string().max(100).describe(`Type ${what.word} to confirm`) }),
          }),
        },
        requestState: token,
      }) as unknown as Record<string, unknown>,
    };
  }
  return {
    confirmed: false,
    result: {
      content: [{
        type: "text",
        text:
          `Confirmation needed: ${message} Show this to the user and ask them to type ${what.word}. ` +
          `Only if they do, call ${tool} again with the same arguments plus confirmation: { token: "${token}", typed: <exactly what they typed> }. ` +
          `The token works once the user confirms, for 5 minutes, for this user only. Nothing has been changed yet.`,
      }],
      isError: true, // not done yet
    },
  };
}

// ---- 2. One wrapper around every tool: scopes, read limit, logs and audit ----

export const SCOPES = { read: "sales:read", write: "sales:write" } as const;
const READ_LIMIT = 120; // reads per user per minute (writes: 20, step 11)

/**
 * Scope enforcement. "report" logs a missing scope but allows the call; "enforce" refuses it
 * with 403. Rolled out as "report" first, to confirm that live Claude and ChatGPT tokens carry
 * the scopes before enforcing (see SECURITY.md).
 */
function scopeMode(): "report" | "enforce" {
  return String(env.SCOPE_MODE) === "enforce" ? "enforce" : "report";
}

/** Writes one structured log line. IDs and outcomes only: never arguments, secrets or names. */
function logCall(ctx: TenantContext, tool: string, kind: "read" | "write", outcome: string, started: number, extra: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event: "tool_call", tool, kind, outcome, ms: Date.now() - started, user: ctx.userId, org: ctx.orgId, request: ctx.requestId, ...extra }));
}

async function audit(ctx: TenantContext, tool: string, outcome: string, ms: number): Promise<void> {
  try {
    await forTenant(ctx, (db) =>
      db.query("INSERT INTO audit_log (org_id, request_id, user_id, tool, outcome, duration_ms) VALUES ($1, $2, $3, $4, $5, $6)", [ctx.orgId, ctx.requestId, ctx.userId, tool, outcome, ms]),
    );
  } catch (error) {
    console.error("audit write failed:", error instanceof Error ? error.name : "unknown");
  }
}

function outcomeOf(result: unknown): "ok" | "error" | "refused" | "confirmation_required" {
  const r = result as { isError?: boolean; resultType?: string; content?: { text?: string }[] } | undefined;
  if (r?.resultType === "input_required") return "confirmation_required";
  const text = r?.content?.[0]?.text ?? "";
  if (r?.isError && text.startsWith("Confirmation needed")) return "confirmation_required";
  if (r?.isError && /^(402|403|429)|^Not done/.test(text)) return "refused";
  return r?.isError ? "error" : "ok";
}

/**
 * Wraps registerTool so that EVERY tool (including MCP Apps tools, which register through it)
 * gets the same checks, with no way to forget one when a tool is added:
 *   - scope: sales:read for read-only tools, sales:write for the rest;
 *   - the per-user read limit (writes already have theirs, in writeGuard);
 *   - one structured log line per call, and an audit_log row for every write.
 */
export function hardenTools(server: McpServer, ctx: TenantContext): void {
  const register = server.registerTool.bind(server);
  // any: registerTool is heavily overloaded; the wrapper passes every argument through unchanged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = (name: string, config: any, callback: (...a: any[]) => any) => {
    const kind: "read" | "write" = config?.annotations?.readOnlyHint === true ? "read" : "write";
    const needed = kind === "read" ? SCOPES.read : SCOPES.write;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const wrapped = async (...callArgs: any[]) => {
      const started = Date.now();
      const scopes = ctx.scopes ?? [];
      if (!scopes.includes(needed)) {
        if (scopeMode() === "enforce") {
          logCall(ctx, name, kind, "refused", started, { missing_scope: needed });
          return { content: [{ type: "text", text: `403 Forbidden: this connection wasn't granted ${needed}. Reconnect the app and approve access.` }], isError: true };
        }
        console.warn(JSON.stringify({ event: "scope_missing", tool: name, scope: needed, granted: scopes }));
      }
      if (kind === "read") {
        const rate = await userState(env, ctx).takeRead().catch(() => ({ allowed: true as const, remaining: 0 }));
        if (!rate.allowed) {
          logCall(ctx, name, kind, "refused", started, { limit: "read" });
          return { content: [{ type: "text", text: `429 Too many requests: at most ${READ_LIMIT} reads a minute. Try again in ${rate.retryAfterSeconds} seconds.` }], isError: true };
        }
      }

      // Step 20: the company's plan and monthly units, checked by the server on every call.
      // The units are taken before the tool runs (so concurrent calls can't all pass the limit)
      // and given back if the call fails or only asks for a confirmation.
      const args = (callArgs[0] ?? {}) as Record<string, unknown>;
      let meter;
      try {
        meter = await meterCall(ctx, name, args);
      } catch (error) {
        console.error("plan check failed:", error instanceof Error ? error.name : "unknown");
        logCall(ctx, name, kind, "error", started);
        return { content: [{ type: "text", text: "The server couldn't check your plan just now. Wait a moment and try again. Nothing was done." }], isError: true };
      }
      if (!meter.ok) {
        logCall(ctx, name, kind, "refused", started, { limit: "plan" });
        return meter.result;
      }
      let result;
      try {
        result = await callback(...callArgs);
      } catch (error) {
        await refundUnits(ctx, meter.month, meter.units).catch(() => {});
        throw error;
      }
      const outcome = outcomeOf(result);
      if (outcome !== "ok") await refundUnits(ctx, meter.month, meter.units).catch(() => {});
      logCall(ctx, name, kind, outcome, started, meter.units ? { units: meter.units } : {});
      if (kind === "write") await audit(ctx, name, outcome, Date.now() - started);
      return result;
    };
    return register(name, config, wrapped);
  };
}
