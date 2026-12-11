import express from "express";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const { PORT = 3000, DATABASE_URL = "", ADMIN_USER = "demo", ADMIN_PASS = "demo123",
  MCP_TOKEN = "change-me", UPI_ID = "", BASE_URL = "", RESEND_API_KEY = "", FROM_EMAIL = "" } = process.env;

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
      return ok({ id, client_page: `${BASE_URL}/i/${id}`, dashboard: `${BASE_URL}/`, reminders_scheduled: a.reminders.length });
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
  const link = payLinkFor(i);
  res.send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Invoice ${esc(i.number)}</title>
<style>body{font:16px system-ui;max-width:460px;margin:40px auto;padding:0 16px;color:#111}.c{border:1px solid #ddd;border-radius:14px;padding:24px}
.a{font-size:34px;font-weight:700}.b{display:block;text-align:center;background:#4f46e5;color:#fff;padding:14px;border-radius:10px;text-decoration:none;margin-top:18px}
.p{color:#16a34a;font-weight:600}.m{color:#666;font-size:14px}</style>
<div class=c><div class=m>Invoice ${esc(i.number)} · for ${esc(i.client)}</div><div class=a>${esc(i.currency)} ${esc(i.amount)}</div>
<p class=m>Due ${esc(i.due_date)}</p><p>${esc(i.notes)}</p>
${i.status === "paid" ? '<p class=p>✓ Paid. Thank you!</p>' : link ? `<a class=b href="${esc(link)}">Pay now</a>` : '<p class=m>Contact the sender to pay.</p>'}</div>`);
}));

/* ---------- admin (basic auth) ---------- */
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
    rs.length ? q(`UPDATE reminders r SET send_on=v.send_on, subject=v.subject, body=v.body
      FROM unnest($1::text[],$2::text[],$3::text[],$4::text[]) AS v(id,send_on,subject,body)
      WHERE r.id=v.id AND r.invoice_id=$5`,
      [rs.map((r) => r.id), rs.map((r) => r.send_on), rs.map((r) => r.subject), rs.map((r) => r.body), req.params.id]) : null
  ]);
  res.json({ ok: true });
}));
app.put("/api/invoices/:id", w(async (req, res) => {
  const b = req.body;
  await q("UPDATE invoices SET number=$1,client=$2,client_email=$3,amount=$4,due_date=$5,notes=$6,pay_link=$7 WHERE id=$8",
    [b.number, b.client, b.client_email, parseFloat(b.amount) || 0, b.due_date, b.notes, b.pay_link, req.params.id]);
  res.json({ ok: true });
}));
app.put("/api/reminders/:id", w(async (req, res) => {
  const b = req.body;
  await q("UPDATE reminders SET send_on=$1,subject=$2,body=$3 WHERE id=$4", [b.send_on, b.subject, b.body, req.params.id]);
  res.json({ ok: true });
}));
app.post("/api/invoices/:id/paid", w(async (req, res) => { await markPaid(req.params.id); res.json({ ok: true }); }));
app.delete("/api/invoices/:id", w(async (req, res) => {
  await q("DELETE FROM reminders WHERE invoice_id=$1", [req.params.id]);
  await q("DELETE FROM invoices WHERE id=$1", [req.params.id]); res.json({ ok: true });
}));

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
const open=d.filter(i=>i.status!=='paid'),done=d.filter(i=>i.status==='paid');
const card=i=>'<div class=card data-id="'+i.id+'"><b>'+E(i.client)+'</b> <span class=tag>'+i.status+'</span> · <a href="/i/'+i.id+'" target=_blank>client page</a>'+
'<div class=g>'+F('number',i.number,'Invoice #')+F('client',i.client,'Client')+F('client_email',i.client_email,'Client email')+F('amount',i.amount,'Amount ('+i.currency+')')+F('due_date',i.due_date,'Due date')+F('pay_link',i.pay_link,'Pay link (blank = UPI)')+'</div>'+
'<label>Notes</label><textarea data-k=notes>'+E(i.notes)+'</textarea>'+
i.reminders.map(r=>'<div class=r data-rid="'+r.id+'"><span class=tag>'+r.status+'</span> '+E(r.tone)+'<div class=g>'+F('send_on',r.send_on,'Send on')+F('subject',r.subject,'Subject')+'</div><textarea rows=4 data-k=body>'+E(r.body)+'</textarea></div>').join('')+
'<button onclick="save(this)">Save</button><button onclick="paid(this)">Mark paid</button><button class=x onclick="del(this)">Delete</button></div>';
const row=i=>'<div class=card data-id="'+i.id+'" style="display:flex;justify-content:space-between;align-items:center"><span><b>'+E(i.client)+'</b> · '+E(i.number)+' · '+E(i.currency)+' '+E(i.amount)+' <span class=tag>paid ✓</span></span><button class=x onclick="del(this)">Delete</button></div>';
document.getElementById('app').innerHTML=(open.length?open.map(card).join(''):'<p>No unpaid invoices. Ask Claude to add one.</p>')+(done.length?'<h3>Paid ('+done.length+')</h3>'+done.map(row).join(''):'')}
const J=(m,u,b)=>fetch(u,{method:m,headers:{'content-type':'application/json'},body:b&&JSON.stringify(b)});
async function save(btn){const c=btn.closest('.card');const inv={};
c.querySelectorAll(':scope>.g [data-k]').forEach(x=>inv[x.dataset.k]=x.value);inv.notes=c.querySelector(':scope>textarea').value;
const rem=[...c.querySelectorAll('.r')].map(r=>({id:r.dataset.rid,send_on:r.querySelector('[data-k=send_on]').value,subject:r.querySelector('[data-k=subject]').value,body:r.querySelector('[data-k=body]').value}));
btn.disabled=true;btn.textContent='Saving…';
const res=await J('PUT','/api/invoices/'+c.dataset.id+'/all',{invoice:inv,reminders:rem});
btn.disabled=false;btn.textContent=res.ok?'Saved ✓':'Failed, retry';setTimeout(()=>btn.textContent='Save',1500)}
async function paid(btn){const c=btn.closest('.card');btn.disabled=true;btn.textContent='Saving…';await J('POST','/api/invoices/'+c.dataset.id+'/paid');load()}
async function del(btn){if(confirm('Delete invoice?')){const c=btn.closest('.card');const id=c.dataset.id;c.remove();await J('DELETE','/api/invoices/'+id)}}
load();
</script>`));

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
            body: JSON.stringify({ from: FROM_EMAIL, to: r.client_email, subject: r.subject, text: `${r.body}\n\nView invoice: ${BASE_URL}/i/${r.invoice_id}` })
          });
          if (resp.ok) status = "sent";
        } catch { }
      }
      await q("UPDATE reminders SET status=$1 WHERE id=$2", [status, r.id]);
    }
  } catch (e) { console.error("tick failed", e.message); }
}
setInterval(tick, 60_000); tick();
app.listen(PORT, () => console.log("Chaser on " + PORT));