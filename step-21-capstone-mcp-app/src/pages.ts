/**
 * The three pages a person sees while connecting Claude or ChatGPT to this server:
 *
 *   /login           sign in, or create an account
 *   /select-company  choose which company this connection is for (only if they have several)
 *   /consent         allow or refuse the AI app
 *
 * Better Auth sends the person to each page with a signed copy of the AI app's request in
 * the address (the "oauth query"). Each page posts that query back with its answer, so
 * Better Auth can check it wasn't changed and carry on with the sign-in.
 *
 * Every name shown here (people, companies, apps) is escaped, because people choose
 * those names and could otherwise smuggle HTML or scripts into the page.
 */
import type { Auth } from "./auth";

/** Makes text safe to put inside HTML. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Shared browser code: rebuilds the signed query and posts answers to Better Auth. */
const CLIENT_SCRIPT = `
// Only the parameters Better Auth signed (listed in ba_param) plus the signature go back.
function signedQuery() {
  const params = new URLSearchParams(location.search);
  if (!params.has("sig")) return undefined;
  const names = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [key, value] of params) if (key === "sig" || key === "ba_param" || names.has(key)) out.append(key, value);
  return out.toString();
}
// Posts JSON to Better Auth. If the answer carries a next address, go there.
async function post(path, body) {
  const res = await fetch("/api/auth" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ ...body, oauth_query: signedQuery() }),
  });
  const raw = await res.text();
  let data = {};
  try { data = JSON.parse(raw); } catch { data = {}; }
  if (!res.ok) {
    // Better Auth explains problems in "message", or (for the app-connection steps) in
    // "error_description" / "error". Show the real reason instead of a vague one.
    const reason = data.message || data.error_description || data.error || "";
    if (/expire|invalid.*(sig|query)|signature/i.test(reason)) {
      throw new Error("This sign-in link has expired (they last 10 minutes). Go back to the app and connect again.");
    }
    if (res.status === 429) throw new Error("Too many attempts. Wait a minute and try again.");
    // Not from Better Auth (no explanation): say what came back, so it can be diagnosed.
    throw new Error(reason || "Something went wrong (" + res.status + (raw ? ": " + raw.slice(0, 80) : "") + "). Please try again.");
  }
  if (data.url) { location.href = data.url; return null; }
  return data;
}
function showError(e) {
  const box = document.getElementById("error");
  box.textContent = e.message;
  box.hidden = false;
}
`;

function page(title: string, body: string, script = ""): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)} · Stockroom Inventory</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f5f2; --card:#fff; --text:#1d1d1b; --muted:#66645f; --accent:#2b5fd9; --line:#dedbd3; --err:#b42318; }
  @media (prefers-color-scheme: dark) { :root { --bg:#151514; --card:#1f1f1d; --text:#f0eee9; --muted:#a8a59d; --accent:#7aa2ff; --line:#34332f; --err:#ff8a80; } }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:16px; background:var(--bg); color:var(--text); font:16px/1.5 system-ui, sans-serif; }
  main { width:100%; max-width:400px; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:28px; }
  h1 { font-size:1.35rem; margin:0 0 6px; }
  p { margin:0 0 16px; color:var(--muted); }
  label { display:block; font-size:.9rem; margin:12px 0 4px; }
  input { width:100%; padding:10px 12px; border:1px solid var(--line); border-radius:8px; background:transparent; color:inherit; font:inherit; }
  button { width:100%; margin-top:16px; padding:11px; border:0; border-radius:8px; background:var(--accent); color:#fff; font:inherit; font-weight:600; cursor:pointer; }
  button.secondary { background:transparent; color:var(--text); border:1px solid var(--line); }
  button:disabled { opacity:.6; cursor:wait; }
  .switch { margin-top:16px; text-align:center; font-size:.9rem; }
  .switch a { color:var(--accent); }
  #error { color:var(--err); margin-top:14px; }
  ul { margin:0 0 8px; padding-left:20px; color:var(--muted); }
  .brand { font-size:.8rem; letter-spacing:.08em; text-transform:uppercase; color:var(--muted); margin-bottom:14px; }
</style>
</head>
<body><main><div class="brand">Stockroom Inventory</div>${body}<p id="error" role="alert" hidden></p></main>
<script>${CLIENT_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // These pages must never be shown inside another site's frame (clickjacking).
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'",
      "cache-control": "no-store",
    },
  });
}

/** /login: sign in, or create an account (which also creates a personal company). */
export function loginPage(): Response {
  return page(
    "Sign in",
    `<h1 id="title">Sign in</h1>
<p id="intro">Sign in to connect your AI app to your Stockroom inventory.</p>
<form id="form">
  <div id="name-row" hidden><label for="name">Your name</label><input id="name" autocomplete="name" maxlength="100"></div>
  <label for="email">Email</label><input id="email" type="email" autocomplete="email" required>
  <label for="password">Password</label><input id="password" type="password" autocomplete="current-password" minlength="8" maxlength="128" required>
  <button id="submit">Sign in</button>
</form>
<div class="switch" id="switch">New here? <a href="#" id="toggle">Create an account</a></div>`,
    `
let mode = "signin";
function toggle(e) {
  e.preventDefault();
  mode = mode === "signin" ? "signup" : "signin";
  const up = mode === "signup";
  document.getElementById("title").textContent = up ? "Create an account" : "Sign in";
  document.getElementById("intro").textContent = up ? "Your account comes with its own company, with you as its admin." : "Sign in to connect your AI app to your Stockroom inventory.";
  document.getElementById("name-row").hidden = !up;
  document.getElementById("name").required = up;
  document.getElementById("password").autocomplete = up ? "new-password" : "current-password";
  document.getElementById("submit").textContent = up ? "Create account" : "Sign in";
  document.getElementById("switch").innerHTML = up ? 'Already have an account? <a href="#" id="toggle">Sign in</a>' : 'New here? <a href="#" id="toggle">Create an account</a>';
  document.getElementById("toggle").onclick = toggle;
}
document.getElementById("toggle").onclick = toggle;
document.getElementById("form").onsubmit = async (e) => {
  e.preventDefault();
  const button = document.getElementById("submit");
  button.disabled = true;
  document.getElementById("error").hidden = true;
  const email = document.getElementById("email").value.trim();
  const password = document.getElementById("password").value;
  try {
    const done = mode === "signup"
      ? await post("/sign-up/email", { name: document.getElementById("name").value.trim(), email, password })
      : await post("/sign-in/email", { email, password });
    // Not in the middle of connecting an app: just confirm.
    if (done) document.querySelector("main").innerHTML = '<div class="brand">Stockroom Inventory</div><h1>You are signed in</h1><p>You can close this page and connect Stockroom Inventory from Claude or ChatGPT.</p>';
  } catch (err) { showError(err); button.disabled = false; }
};`,
  );
}

interface Company {
  id: string;
  name: string;
  role: string;
}

/** /select-company: pick the company this connection is for. */
export async function selectCompanyPage(request: Request, auth: Auth, db: D1Database): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return Response.redirect(new URL(`/login${new URL(request.url).search}`, request.url).toString(), 302);

  const { results: companies } = await db
    .prepare(
      `SELECT o.id AS id, o.name AS name, m.role AS role
         FROM member m JOIN organization o ON o.id = m.organizationId
        WHERE m.userId = ? ORDER BY o.name`,
    )
    .bind(session.user.id)
    .all<Company>();

  const buttons = companies
    .map(
      (c) =>
        `<button type="button" class="secondary" data-org="${escapeHtml(c.id)}">${escapeHtml(c.name)} <small>(${escapeHtml(c.role)})</small></button>`,
    )
    .join("\n");

  return page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p>Which company is this connection for? The AI app will only see that company's inventory.</p>
${companies.length ? buttons : "<p>You are not a member of any company yet.</p>"}`,
    `
for (const button of document.querySelectorAll("button[data-org]")) {
  button.onclick = async () => {
    for (const b of document.querySelectorAll("button")) b.disabled = true;
    try {
      // Make it the session's chosen company, then let Better Auth continue to the approval page.
      await post("/organization/set-active", { organizationId: button.dataset.org });
      await post("/oauth2/continue", { postLogin: true });
    } catch (err) { showError(err); for (const b of document.querySelectorAll("button")) b.disabled = false; }
  };
}`,
  );
}

/** /consent: allow or refuse the AI app. */
export async function consentPage(request: Request, auth: Auth, db: D1Database): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return Response.redirect(new URL(`/login${new URL(request.url).search}`, request.url).toString(), 302);

  const query = new URL(request.url).searchParams;
  const clientId = query.get("client_id") ?? "";
  // An app that registers itself can pick any name, even "Claude". Where it sends you back
  // afterwards can't be faked (Better Auth only allows the app's registered addresses),
  // so it is shown too, for the person to check.
  let returnHost = "";
  try {
    returnHost = new URL(query.get("redirect_uri") ?? "").host;
  } catch {
    returnHost = "";
  }
  const client = await db
    .prepare("SELECT name FROM oauthClient WHERE clientId = ?")
    .bind(clientId)
    .first<{ name: string | null }>();
  const appName = client?.name || (clientId.startsWith("https://") ? new URL(clientId).hostname : "An AI app");

  const activeOrg = (session.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? "";
  const company = await db.prepare("SELECT name FROM organization WHERE id = ?").bind(activeOrg).first<{ name: string }>();

  return page(
    "Allow access",
    `<h1>Allow ${escapeHtml(appName)}?</h1>
<p>Signed in as ${escapeHtml(session.user.email)}, for <strong>${escapeHtml(company?.name ?? "your company")}</strong>.</p>
<p>${escapeHtml(appName)} will be able to:</p>
<ul><li>read <strong>this company's</strong> inventory: products, stock levels, suppliers and purchase orders</li><li>record stock changes and create purchase orders for you, within your role (anything that can't be undone asks you first)</li><li>see your name and email</li></ul>
<p>It can't see any other company's data.</p>
${returnHost ? `<p>After you answer, you'll be sent back to <strong>${escapeHtml(returnHost)}</strong>. Only allow it if that's the app you're connecting.</p>` : ""}
<button id="allow">Allow</button>
<button id="deny" class="secondary">Don't allow</button>
<div class="switch">Not you? <a href="#" id="switch-account">Use a different account</a></div>`,
    `
async function answer(accept) {
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  try { await post("/oauth2/consent", { accept }); }
  catch (err) { showError(err); for (const b of document.querySelectorAll("button")) b.disabled = false; }
}
document.getElementById("allow").onclick = () => answer(true);
document.getElementById("deny").onclick = () => answer(false);
// Sign out, then back to the sign-in page with the same signed request, so connecting
// the AI app carries on as whoever signs in next (two staff can share one computer).
document.getElementById("switch-account").onclick = async (e) => {
  e.preventDefault();
  await fetch("/api/auth/sign-out", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: "{}" });
  location.href = "/login" + location.search;
};`,
  );
}
