import express from "express";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const { PORT = 3000, DATABASE_URL = "", ADMIN_USER = "demo", ADMIN_PASS = "demo123",
  MCP_TOKEN = "change-me", UPI_ID = "", BASE_URL = "", RESEND_API_KEY = "", FROM_EMAIL = "" } = process.env;

const BASE = BASE_URL.trim().replace(/\/+$/, "");
const pool = new pg.Pool({
  connectionString: DATABASE_URL, max: 5,
  ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false }
});
const q = async (sql, params = []) => (await pool.query(sql, params)).rows;
await q(`CREATE TABLE IF NOT EXISTS invoices(id TEXT PRIMARY KEY, number TEXT, client TEXT, client_email TEXT,
  amount DOUBLE PRECISION, currency TEXT DEFAULT 'INR', due_date TEXT, notes TEXT, pay_link TEXT,
  status TEXT DEFAULT 'unpaid', created TIMESTAMPTZ DEFAULT now())`);
await q(`CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, invoice_id TEXT, send_on TEXT, tone TEXT,
  subject TEXT, body TEXT, status TEXT DEFAULT 'pending')`);

const today = () => new Date().toISOString().slice(0, 10);
async function allInvoices() {
  const inv = await q("SELECT * FROM invoices ORDER BY created DESC");
  const rem = await q("SELECT * FROM reminders ORDER BY send_on");
  return inv.map((i) => ({ ...i, reminders: rem.filter((r) => r.invoice_id === i.id) }));
}
const payLinkFor = (i) => i.pay_link || (UPI_ID ? `upi://pay?pa=${UPI_ID}&am=${i.amount}&cu=INR&tn=${encodeURIComponent("Invoice " + (i.number || ""))}` : "");
async function addReminders(invoice_id, list = []) {
  for (const r of list)
    await q("INSERT INTO reminders(id,invoice_id,send_on,tone,subject,body) VALUES($1,$2,$3,$4,$5,$6)",
      [randomUUID(), invoice_id, r.send_on, r.tone || "", r.subject, r.body]);
}
async function markPaid(id) {
  await q("UPDATE invoices SET status='paid' WHERE id=$1", [id]);
  await q("UPDATE reminders SET status='cancelled' WHERE invoice_id=$1 AND status IN('pending','due')", [id]);
}

/* ---------- MCP ---------- */
const reminderShape = z.object({
  send_on: z.string().describe("YYYY-MM-DD"),
  tone: z.string().optional().describe("friendly | firm | final"),
  subject: z.string(), body: z.string().describe("Full email text, written by you")
});
function buildMcp() {
  const s = new McpServer({ name: "chaser", version: "1.0.0" });
  const ok = (o) => ({ content: [{ type: "text", text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });
  s.tool("create_invoice",
    "Save an invoice you extracted (from a PDF, photo or text) plus an escalating reminder sequence you wrote (e.g. 3 days before due, on due date, +7, +14 days). Always include the reminders.",
    {
      number: z.string().optional(), client: z.string(), client_email: z.string().optional(), amount: z.number(),
      currency: z.string().default("INR"), due_date: z.string().describe("YYYY-MM-DD"), notes: z.string().optional(),
      pay_link: z.string().optional(), reminders: z.array(reminderShape)
    },
    async (a) => {
      const id = randomUUID().slice(0, 8);
      await q("INSERT INTO invoices(id,number,client,client_email,amount,currency,due_date,notes,pay_link) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [id, a.number || "", a.client, a.client_email || "", a.amount, a.currency, a.due_date, a.notes || "", a.pay_link || ""]);
      await addReminders(id, a.reminders);
      return ok({ id, client_page: `${BASE}/i/${id}`, dashboard: `${BASE}/`, reminders_scheduled: a.reminders.length });
    });
  s.tool("list_invoices", "List invoices with status and reminder schedule.", { status: z.enum(["unpaid", "paid", "all"]).default("all") },
    async ({ status }) => ok((await allInvoices()).filter((i) => status === "all" || i.status === status)
      .map((i) => ({ id: i.id, client: i.client, amount: i.amount, due_date: i.due_date, status: i.status, reminders: i.reminders.map((r) => `${r.send_on} ${r.status}`) }))));
  s.tool("add_reminders", "Add more reminders to an existing invoice.", { invoice_id: z.string(), reminders: z.array(reminderShape) },
    async (a) => { await addReminders(a.invoice_id, a.reminders); return ok("added"); });
  s.tool("mark_paid", "Mark an invoice paid and cancel pending reminders.", { invoice_id: z.string() },
    async ({ invoice_id }) => { await markPaid(invoice_id); return ok("marked paid"); });
  return s;
}

const app = express();
app.use(express.json({ limit: "2mb" }));
const w = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.get("/health", (_, res) => res.send("ok"));
app.post("/mcp/:token", w(async (req, res) => {
  if (req.params.token !== MCP_TOKEN) return res.status(401).json({ error: "bad token" });
  const server = buildMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}));
app.get("/mcp/:token", (_, res) => res.status(405).end());

/* ---------- public client page ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
app.get("/i/:id", w(async (req, res) => {
  const [i] = await q("SELECT * FROM invoices WHERE id=$1", [req.params.id]);
  if (!i) return res.status(404).send("Not found");
  const link = payLinkFor(i), paid = i.status === "paid";
  const amount = new Intl.NumberFormat("en-IN", { style: "currency", currency: i.currency || "INR", minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(i.amount);
  const d = Math.round((Date.parse(i.due_date + "T00:00:00Z") - Date.parse(today() + "T00:00:00Z")) / 864e5);
  const dueText = isNaN(d) ? "" : d < 0 ? `Overdue by ${-d} day${d === -1 ? "" : "s"}` : d === 0 ? "Due today" : `Due in ${d} day${d === 1 ? "" : "s"}`;
  const dueDate = isNaN(Date.parse(i.due_date)) ? "" : new Date(i.due_date + "T00:00:00Z").toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  res.send(`<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Invoice ${esc(i.number)} for ${esc(i.client)}</title>
<link rel=preconnect href="https://fonts.googleapis.com"><link rel=preconnect href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700&family=IBM+Plex+Sans:wght@400;500&display=swap" rel=stylesheet>
<style>:root{--bg:#f3f5f7;--s:#fff;--ink:#0f1b2d;--m:#5b6678;--l:#e1e6ec;--ok:#0e7c66;--bad:#b42318;--warn:#9a6700;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--bg:#0c121b;--s:#141c28;--ink:#eaf0f7;--m:#93a0b3;--l:#243042;--ok:#3ecf9f;--bad:#ff8a80;--warn:#f0b429;color-scheme:dark}}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 "IBM Plex Sans",system-ui,sans-serif;display:flex;justify-content:center;align-items:flex-start;min-height:100vh;padding:24px 16px}
main{width:100%;max-width:460px;background:var(--s);border:1px solid var(--l);border-radius:16px;padding:28px}
.m{color:var(--m);font-size:14px;margin:0}.a{font:700 clamp(34px,10vw,44px)/1.1 "Bricolage Grotesque",system-ui,sans-serif;letter-spacing:-.025em;margin:6px 0 4px;font-variant-numeric:tabular-nums}
.st{font-weight:500;margin:0 0 20px}.st.overdue{color:var(--bad)}.st.soon{color:var(--warn)}.st.paid{color:var(--ok)}
dl{margin:0 0 20px;border-top:1px solid var(--l)}dl div{display:flex;justify-content:space-between;gap:16px;padding:10px 0;border-bottom:1px solid var(--l)}dt{color:var(--m)}dd{margin:0;text-align:right}
.b{display:block;text-align:center;background:var(--ink);color:var(--bg);padding:14px;border-radius:10px;text-decoration:none;font-weight:500}.b:focus-visible{outline:2px solid #2563eb;outline-offset:2px}
.m.n{margin:14px 0 0}footer.m{margin-top:24px}</style>
<main><p class=m>Invoice ${esc(i.number || "")}</p><div class=a>${esc(amount)}</div>
${paid ? '<p class="st paid">Paid. Thank you!</p>' : `<p class="st ${d < 0 ? "overdue" : d <= 7 ? "soon" : ""}">${esc(dueText)}</p>`}
<dl><div><dt>Billed to</dt><dd>${esc(i.client)}</dd></div>${dueDate ? `<div><dt>Due date</dt><dd>${esc(dueDate)}</dd></div>` : ""}${i.notes ? `<div><dt>Details</dt><dd>${esc(i.notes)}</dd></div>` : ""}</dl>
${paid ? "" : link ? `<a class=b href="${esc(link)}">Pay ${esc(amount)}</a>${link.startsWith("upi:") ? '<p class="m n">Opens your UPI app. On a computer, open this page on your phone.</p>' : ""}` : '<p class=m>Ask the sender how to pay this invoice.</p>'}
<footer class=m>Payment reminders by Chaser</footer></main></html>`);
}));

/* ---------- admin (basic auth, dashboard + API only) ---------- */
app.use((req, res, next) => {
  if (req.path !== "/" && !req.path.startsWith("/api")) return res.status(404).json({ error: "not found" });
  const [u, p] = Buffer.from((req.headers.authorization || "").split(" ")[1] || "", "base64").toString().split(":");
  if (u === ADMIN_USER && p === ADMIN_PASS) return next();
  res.set("WWW-Authenticate", 'Basic realm="Chaser"').status(401).send("Login required");
});
app.get("/api/invoices", w(async (_, res) => res.json(await allInvoices())));
app.put("/api/invoices/:id/all", w(async (req, res) => {
  const { invoice: b, reminders: rs = [] } = req.body;
  await Promise.all([
    q("UPDATE invoices SET number=$1,client=$2,client_email=$3,amount=$4,due_date=$5,notes=$6,pay_link=$7 WHERE id=$8",
      [b.number, b.client, b.client_email, parseFloat(b.amount) || 0, b.due_date, b.notes, b.pay_link, req.params.id]),
    rs.length ? q(`UPDATE reminders r SET send_on=v.send_on, subject=v.subject, body=v.body, status=CASE WHEN r.status='due' THEN 'pending' ELSE r.status END
      FROM unnest($1::text[],$2::text[],$3::text[],$4::text[]) AS v(id,send_on,subject,body)
      WHERE r.id=v.id AND r.invoice_id=$5`,
      [rs.map((r) => r.id), rs.map((r) => r.send_on), rs.map((r) => r.subject), rs.map((r) => r.body), req.params.id]) : null
  ]);
  res.json({ ok: true });
}));
app.post("/api/invoices/:id/paid", w(async (req, res) => { await markPaid(req.params.id); res.json({ ok: true }); }));
app.delete("/api/invoices/:id", w(async (req, res) => {
  await q("DELETE FROM reminders WHERE invoice_id=$1", [req.params.id]);
  await q("DELETE FROM invoices WHERE id=$1", [req.params.id]); res.json({ ok: true });
}));

app.get("/api/test-email", w(async (req, res) => {
  const to = String(req.query.to || "");
  const out = {
    resend_key_set: !!RESEND_API_KEY, from_email: FROM_EMAIL || null, base_url: BASE || null,
    server_date_utc: today(), reminders_by_status: await q("SELECT status, count(*)::int AS n FROM reminders GROUP BY status")
  };
  if (to && RESEND_API_KEY && FROM_EMAIL) {
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ from: FROM_EMAIL, to, subject: "Chaser test email", text: "If you can read this, Resend is working." })
      });
      out.resend_status = r.status; out.resend_response = await r.text();
    } catch (e) { out.resend_error = e.message; }
  } else if (to) out.note = "Not sent: RESEND_API_KEY or FROM_EMAIL is missing on the server.";
  res.json(out);
}));

const UI = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");
app.get("/", (_, res) => res.type("html").send(UI));

app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: "server error" }); });

/* ---------- scheduler (no AI, just dates; catches up after the host wakes) ---------- */
async function tick() {
  try {
    const due = await q(`SELECT r.*, i.client_email, i.status AS istatus FROM reminders r JOIN invoices i ON i.id=r.invoice_id
      WHERE r.status='pending' AND r.send_on<=$1`, [today()]);
    for (const r of due) {
      if (r.istatus === "paid") { await q("UPDATE reminders SET status='cancelled' WHERE id=$1", [r.id]); continue; }
      let status = "due";
      if (RESEND_API_KEY && FROM_EMAIL && r.client_email) {
        try {
          const resp = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
            body: JSON.stringify({ from: FROM_EMAIL, to: r.client_email, subject: r.subject, text: `${r.body}\n\nView invoice: ${BASE}/i/${r.invoice_id}` })
          });
          if (resp.ok) status = "sent";
          else console.error("Resend failed", resp.status, await resp.text());
        } catch (e) { console.error("Resend error", e.message); }
      }
      await q("UPDATE reminders SET status=$1 WHERE id=$2", [status, r.id]);
    }
  } catch (e) { console.error("tick failed", e.message); }
}
setInterval(tick, 60_000); tick();
app.listen(PORT, () => console.log("Chaser on " + PORT));