import express from "express";
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const { PORT = 3000, DATA_DIR = ".", ADMIN_USER = "demo", ADMIN_PASS = "demo123",
  MCP_TOKEN = "change-me", UPI_ID = "", BASE_URL = "", RESEND_API_KEY = "", FROM_EMAIL = "" } = process.env;

const db = new Database(`${DATA_DIR}/chaser.db`);
db.exec(`
CREATE TABLE IF NOT EXISTS invoices(id TEXT PRIMARY KEY, number TEXT, client TEXT, client_email TEXT,
  amount REAL, currency TEXT DEFAULT 'INR', due_date TEXT, notes TEXT, pay_link TEXT,
  status TEXT DEFAULT 'unpaid', created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY, invoice_id TEXT, send_on TEXT, tone TEXT,
  subject TEXT, body TEXT, status TEXT DEFAULT 'pending');`);

const today = () => new Date().toISOString().slice(0, 10);
const invWithRem = (i) => ({ ...i, reminders: db.prepare("SELECT * FROM reminders WHERE invoice_id=? ORDER BY send_on").all(i.id) });
const allInvoices = () => db.prepare("SELECT * FROM invoices ORDER BY created DESC").all().map(invWithRem);
const payLinkFor = (i) => i.pay_link || (UPI_ID ? `upi://pay?pa=${UPI_ID}&am=${i.amount}&cu=INR&tn=${encodeURIComponent("Invoice " + (i.number || ""))}` : "");

function addReminders(invoice_id, list = []) {
  const st = db.prepare("INSERT INTO reminders(id,invoice_id,send_on,tone,subject,body) VALUES(?,?,?,?,?,?)");
  for (const r of list) st.run(randomUUID(), invoice_id, r.send_on, r.tone || "", r.subject, r.body);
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
    { number: z.string().optional(), client: z.string(), client_email: z.string().optional(), amount: z.number(),
      currency: z.string().default("INR"), due_date: z.string().describe("YYYY-MM-DD"), notes: z.string().optional(),
      pay_link: z.string().optional(), reminders: z.array(reminderShape) },
    async (a) => {
      const id = randomUUID().slice(0, 8);
      db.prepare("INSERT INTO invoices(id,number,client,client_email,amount,currency,due_date,notes,pay_link) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(id, a.number || "", a.client, a.client_email || "", a.amount, a.currency, a.due_date, a.notes || "", a.pay_link || "");
      addReminders(id, a.reminders);
      return ok({ id, client_page: `${BASE_URL}/i/${id}`, dashboard: `${BASE_URL}/`, reminders_scheduled: a.reminders.length });
    });
  s.tool("list_invoices", "List invoices with status and reminder schedule.", { status: z.enum(["unpaid", "paid", "all"]).default("all") },
    async ({ status }) => ok(allInvoices().filter((i) => status === "all" || i.status === status)
      .map((i) => ({ id: i.id, client: i.client, amount: i.amount, due_date: i.due_date, status: i.status, reminders: i.reminders.map((r) => `${r.send_on} ${r.status}`) }))));
  s.tool("add_reminders", "Add more reminders to an existing invoice.", { invoice_id: z.string(), reminders: z.array(reminderShape) },
    async (a) => { addReminders(a.invoice_id, a.reminders); return ok("added"); });
  s.tool("mark_paid", "Mark an invoice paid and cancel pending reminders.", { invoice_id: z.string() },
    async ({ invoice_id }) => { markPaid(invoice_id); return ok("marked paid"); });
  return s;
}
function markPaid(id) {
  db.prepare("UPDATE invoices SET status='paid' WHERE id=?").run(id);
  db.prepare("UPDATE reminders SET status='cancelled' WHERE invoice_id=? AND status IN('pending','due')").run(id);
}

const app = express();
app.use(express.json({ limit: "2mb" }));

app.post("/mcp/:token", async (req, res) => {
  if (req.params.token !== MCP_TOKEN) return res.status(401).json({ error: "bad token" });
  const server = buildMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.get("/mcp/:token", (_, res) => res.status(405).end());

/* ---------- public client page ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
app.get("/i/:id", (req, res) => {
  const i = db.prepare("SELECT * FROM invoices WHERE id=?").get(req.params.id);
  if (!i) return res.status(404).send("Not found");
  const link = payLinkFor(i);
  res.send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Invoice ${esc(i.number)}</title>
<style>body{font:16px system-ui;max-width:460px;margin:40px auto;padding:0 16px;color:#111}.c{border:1px solid #ddd;border-radius:14px;padding:24px}
.a{font-size:34px;font-weight:700}.b{display:block;text-align:center;background:#4f46e5;color:#fff;padding:14px;border-radius:10px;text-decoration:none;margin-top:18px}
.p{color:#16a34a;font-weight:600}.m{color:#666;font-size:14px}</style>
<div class=c><div class=m>Invoice ${esc(i.number)} · for ${esc(i.client)}</div><div class=a>${esc(i.currency)} ${esc(i.amount)}</div>
<p class=m>Due ${esc(i.due_date)}</p><p>${esc(i.notes)}</p>
${i.status === "paid" ? '<p class=p>✓ Paid. Thank you!</p>' : link ? `<a class=b href="${esc(link)}">Pay now</a>` : '<p class=m>Contact the sender to pay.</p>'}</div>`);
});

/* ---------- admin (basic auth) ---------- */
app.use((req, res, next) => {
  const [u, p] = Buffer.from((req.headers.authorization || "").split(" ")[1] || "", "base64").toString().split(":");
  if (u === ADMIN_USER && p === ADMIN_PASS) return next();
  res.set("WWW-Authenticate", 'Basic realm="Chaser"').status(401).send("Login required");
});
app.get("/api/invoices", (_, res) => res.json(allInvoices()));
app.put("/api/invoices/:id", (req, res) => {
  const b = req.body;
  db.prepare("UPDATE invoices SET number=?,client=?,client_email=?,amount=?,due_date=?,notes=?,pay_link=? WHERE id=?")
    .run(b.number, b.client, b.client_email, b.amount, b.due_date, b.notes, b.pay_link, req.params.id);
  res.json({ ok: true });
});
app.put("/api/reminders/:id", (req, res) => {
  const b = req.body;
  db.prepare("UPDATE reminders SET send_on=?,subject=?,body=? WHERE id=?").run(b.send_on, b.subject, b.body, req.params.id);
  res.json({ ok: true });
});
app.post("/api/invoices/:id/paid", (req, res) => { markPaid(req.params.id); res.json({ ok: true }); });
app.delete("/api/invoices/:id", (req, res) => {
  db.prepare("DELETE FROM reminders WHERE invoice_id=?").run(req.params.id);
  db.prepare("DELETE FROM invoices WHERE id=?").run(req.params.id); res.json({ ok: true });
});

app.get("/", (_, res) => res.send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Chaser</title>
<style>:root{--bg:#f6f6fb;--c:#fff;--t:#111;--m:#666;--l:#ddd}@media(prefers-color-scheme:dark){:root{--bg:#111;--c:#1c1c22;--t:#eee;--m:#999;--l:#333}}
body{font:15px system-ui;background:var(--bg);color:var(--t);max-width:820px;margin:0 auto;padding:20px}
.card{background:var(--c);border:1px solid var(--l);border-radius:12px;padding:16px;margin:14px 0}
input,textarea{width:100%;box-sizing:border-box;padding:7px;margin:3px 0 8px;border:1px solid var(--l);border-radius:6px;background:var(--bg);color:var(--t);font:inherit}
.g{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}button{padding:7px 12px;border-radius:8px;border:0;background:#4f46e5;color:#fff;cursor:pointer;margin-right:6px}
button.x{background:#b91c1c}.tag{font-size:12px;padding:2px 8px;border-radius:99px;background:var(--l)}label{font-size:12px;color:var(--m)}.r{border-top:1px dashed var(--l);padding-top:10px}</style>
<h1>Chaser</h1><p style="color:var(--m)">Invoices Claude sent in. Edit anything, then save. Reminders go out automatically.</p><div id=app>Loading…</div>
<script>
const E=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const F=(k,v,l)=>'<div><label>'+l+'</label><input data-k="'+k+'" value="'+E(v)+'"></div>';
async function load(){const d=await (await fetch('/api/invoices')).json();
document.getElementById('app').innerHTML=d.length?d.map(i=>'<div class=card data-id="'+i.id+'"><b>'+E(i.client)+'</b> <span class=tag>'+i.status+'</span> · <a href="/i/'+i.id+'" target=_blank>client page</a>'+
'<div class=g>'+F('number',i.number,'Invoice #')+F('client',i.client,'Client')+F('client_email',i.client_email,'Client email')+F('amount',i.amount,'Amount ('+i.currency+')')+F('due_date',i.due_date,'Due date')+F('pay_link',i.pay_link,'Pay link (blank = UPI)')+'</div>'+
'<label>Notes</label><textarea data-k=notes>'+E(i.notes)+'</textarea>'+
i.reminders.map(r=>'<div class=r data-rid="'+r.id+'"><span class=tag>'+r.status+'</span> '+E(r.tone)+'<div class=g>'+F('send_on',r.send_on,'Send on')+F('subject',r.subject,'Subject')+'</div><textarea rows=4 data-k=body>'+E(r.body)+'</textarea></div>').join('')+
'<button onclick="save(this)">Save</button><button onclick="paid(\\''+i.id+'\\')">Mark paid</button><button class=x onclick="del(\\''+i.id+'\\')">Delete</button></div>').join(''):'<p>No invoices yet. Ask Claude to add one.</p>'}
const J=(m,u,b)=>fetch(u,{method:m,headers:{'content-type':'application/json'},body:b&&JSON.stringify(b)});
const vals=el=>Object.fromEntries([...el.querySelectorAll(':scope>.g [data-k],:scope>[data-k],:scope>textarea[data-k]')].map(x=>[x.dataset.k,x.value]));
async function save(btn){const c=btn.closest('.card');const v={};c.querySelectorAll(':scope>.g [data-k]').forEach(x=>v[x.dataset.k]=x.value);v.notes=c.querySelector(':scope>textarea').value;
await J('PUT','/api/invoices/'+c.dataset.id,v);
for(const r of c.querySelectorAll('.r')){const o={};r.querySelectorAll('[data-k]').forEach(x=>o[x.dataset.k]=x.value);await J('PUT','/api/reminders/'+r.dataset.rid,o)}
btn.textContent='Saved ✓';setTimeout(load,700)}
async function paid(id){await J('POST','/api/invoices/'+id+'/paid');load()}
async function del(id){if(confirm('Delete invoice?')){await J('DELETE','/api/invoices/'+id);load()}}
load();
</script>`));

/* ---------- scheduler (no AI, just dates) ---------- */
async function tick() {
  const due = db.prepare(`SELECT r.*, i.client_email, i.client, i.status istatus FROM reminders r JOIN invoices i ON i.id=r.invoice_id
    WHERE r.status='pending' AND r.send_on<=?`).all(today());
  for (const r of due) {
    if (r.istatus === "paid") { db.prepare("UPDATE reminders SET status='cancelled' WHERE id=?").run(r.id); continue; }
    let status = "due";
    if (RESEND_API_KEY && FROM_EMAIL && r.client_email) {
      try {
        const resp = await fetch("https://api.resend.com/emails", { method: "POST",
          headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
          body: JSON.stringify({ from: FROM_EMAIL, to: r.client_email, subject: r.subject, text: `${r.body}\n\nView invoice: ${BASE_URL}/i/${r.invoice_id}` }) });
        if (resp.ok) status = "sent";
      } catch {}
    }
    db.prepare("UPDATE reminders SET status=? WHERE id=?").run(status, r.id);
  }
}
setInterval(tick, 60_000); tick();
app.listen(PORT, () => console.log("Chaser on " + PORT));
