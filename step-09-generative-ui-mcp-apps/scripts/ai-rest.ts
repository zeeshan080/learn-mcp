/**
 * bge-m3 embeddings from Node scripts, through Cloudflare's Workers AI REST API, using
 * the same Wrangler login as deploying (or CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID if
 * set). The Worker itself uses the AI binding instead (src/embeddings.ts): same model.
 */
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkVectors } from "../src/embedding-core.ts";

function token(): string {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  // "wrangler whoami" refreshes the saved login if it has expired.
  execSync("npx wrangler whoami", { stdio: "ignore" });
  const file = join(homedir(), ".config", ".wrangler", "config", "default.toml");
  const match = existsSync(file) ? readFileSync(file, "utf8").match(/^oauth_token\s*=\s*"([^"]+)"/m) : null;
  if (!match) throw new Error("Log in with `npx wrangler login`, or set CLOUDFLARE_API_TOKEN.");
  return match[1]!;
}

async function accountId(auth: string): Promise<string> {
  if (process.env.CLOUDFLARE_ACCOUNT_ID) return process.env.CLOUDFLARE_ACCOUNT_ID;
  const res = await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${auth}` } });
  const body = (await res.json()) as { result?: { id: string }[] };
  const id = body.result?.[0]?.id;
  if (!id) throw new Error("Couldn't find your Cloudflare account; set CLOUDFLARE_ACCOUNT_ID.");
  return id;
}

let cached: { auth: string; account: string } | undefined;

export async function embedWithBgeM3(texts: string[]): Promise<number[][]> {
  if (!cached) {
    const auth = token();
    cached = { auth, account: await accountId(auth) };
  }
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += 50) {
    const batch = texts.slice(i, i + 50);
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${cached.account}/ai/run/@cf/baai/bge-m3`, {
      method: "POST",
      headers: { authorization: `Bearer ${cached.auth}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = (await res.json()) as { success?: boolean; result?: { data?: unknown }; errors?: { message: string }[] };
    if (!res.ok || !body.success) throw new Error(`Workers AI failed: ${body.errors?.map((e) => e.message).join("; ") || res.status}`);
    vectors.push(...checkVectors(body.result?.data, batch.length));
  }
  return vectors;
}
