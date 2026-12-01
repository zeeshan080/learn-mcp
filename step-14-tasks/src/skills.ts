/**
 * Skills over MCP (the io.modelcontextprotocol/skills extension), for ONE request.
 *
 *   skill://monthly-sales-review/SKILL.md   shared: the same playbook-free procedure for every
 *                                           company (skills/monthly-sales-review/SKILL.md)
 *   skill://company-playbook/SKILL.md       per company: built from THIS caller's company
 *                                           playbook in Neon, through forTenant()
 *
 * The source is created per request with the tenant context from the verified token, so the
 * per-company skill can only ever describe the caller's company: no company ID comes from
 * input. Everything is returned with cacheScope "private", so no shared cache can hand one
 * company's playbook to another. Each file is listed with its SHA-256 digest: when a playbook
 * changes, its digest changes and clients must ask for approval again before loading it.
 */
import type { Skill } from "@modelcontextprotocol/core/ext/skills";
import { SkillsExtension, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { env } from "cloudflare:workers";
import { getSettings } from "./company";
import { getPlaybook, renderPlaybookSkill } from "./playbook";
import { SKILL_FILES } from "./skills.generated";
import type { TenantContext } from "./tenant";
import { forTenant } from "./tenant-db";

export const SHARED_SKILL_URI = "skill://monthly-sales-review/SKILL.md";
export const PLAYBOOK_SKILL_URI = "skill://company-playbook/SKILL.md";

async function sha256(text: string): Promise<{ digest: string; size: number }> {
  const bytes = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return { digest: `sha256:${hex}`, size: bytes.byteLength };
}

/** The frontmatter block at the top of a SKILL.md, as a plain object (name, description, ...). */
function frontmatterOf(markdown: string): Skill["frontmatter"] {
  const block = markdown.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  const field = (key: string) => block.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]?.trim() ?? "";
  const version = block.match(/^\s+version:\s*"?([^"\n]+)"?$/m)?.[1];
  return { name: field("name"), description: field("description"), ...(version ? { metadata: { version } } : {}) };
}

async function asSkill(uri: string, markdown: string): Promise<Skill> {
  return { uri, frontmatter: frontmatterOf(markdown), resources: [{ uri, ...(await sha256(markdown)) }] };
}

/** This company's playbook skill, rendered from its data (read under row-level security). */
async function playbookMarkdown(ctx: TenantContext): Promise<string> {
  const [playbook, settings, company] = await Promise.all([
    forTenant(ctx, (db) => getPlaybook(db, ctx.orgId)),
    getSettings(ctx),
    env.AUTH_DB.prepare("SELECT name FROM organization WHERE id = ?").bind(ctx.orgId).first<{ name: string }>(),
  ]);
  return renderPlaybookSkill(company?.name ?? "Your company", playbook, settings.currency);
}

export function createSkillSource(ctx: TenantContext): SkillSource {
  const files = async (): Promise<Record<string, string>> => ({
    [SHARED_SKILL_URI]: SKILL_FILES["monthly-sales-review"] ?? "",
    [PLAYBOOK_SKILL_URI]: await playbookMarkdown(ctx),
  });
  return {
    async list() {
      const all = await files();
      return { skills: await Promise.all(Object.entries(all).map(([uri, md]) => asSkill(uri, md))) };
    },
    async get(uri) {
      const md = (await files())[uri];
      return md === undefined ? undefined : asSkill(uri, md);
    },
    async read(uri) {
      const md = (await files())[uri];
      return md === undefined ? undefined : { text: md, mimeType: "text/markdown" };
    },
  };
}

/** Serves the skills on this request's server. Private, never cached (ttl 0). */
export function attachSkills(server: Parameters<SkillsExtension["attach"]>[0], ctx: TenantContext): void {
  new SkillsExtension({ source: createSkillSource(ctx), cacheHint: { ttlMs: 0, cacheScope: "private" } }).attach(server);
}
