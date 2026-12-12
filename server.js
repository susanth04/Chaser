import express from "express";
import pg from "pg";
import * as cheerio from "cheerio";
import dns from "node:dns/promises";
import { randomUUID, createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const { PORT = 3000, DATABASE_URL = "", ADMIN_USER = "demo", ADMIN_PASS = "demo123", MCP_TOKEN = "change-me",
  BASE_URL = "", RESEND_API_KEY = "", FROM_EMAIL = "" } = process.env;

const pool = new pg.Pool({
  connectionString: DATABASE_URL, max: 5,
  ssl: /localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false }
});
const q = async (sql, params = []) => (await pool.query(sql, params)).rows;
await q(`CREATE TABLE IF NOT EXISTS watches(id TEXT PRIMARY KEY, name TEXT, url TEXT, selector TEXT DEFAULT '',
  interval_hours INT DEFAULT 24, notify_email TEXT DEFAULT '', paused BOOLEAN DEFAULT false, last_checked TIMESTAMPTZ,
  last_status TEXT, snapshot TEXT, hash TEXT, prices TEXT DEFAULT '[]', created TIMESTAMPTZ DEFAULT now())`);
await q(`CREATE TABLE IF NOT EXISTS changes(id TEXT PRIMARY KEY, watch_id TEXT, at TIMESTAMPTZ DEFAULT now(),
  added TEXT, removed TEXT, old_prices TEXT, new_prices TEXT, seen BOOLEAN DEFAULT false)`);
await q(`CREATE TABLE IF NOT EXISTS briefings(id TEXT PRIMARY KEY, title TEXT, body TEXT, created TIMESTAMPTZ DEFAULT now())`);
await q(`CREATE TABLE IF NOT EXISTS sandbox(slug TEXT PRIMARY KEY, body TEXT)`);
await q(`INSERT INTO sandbox(slug, body) VALUES('acme-crm', $1) ON CONFLICT DO NOTHING`,
  ["Acme CRM pricing\nStarter plan: ₹999/month\nPro plan: ₹2,499/month\nEnterprise: contact sales\nFree trial: 14 days"]);

/* ---------- helpers ---------- */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isPriv = (ip) => /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip) || /^(::1?$|fc|fd|fe80|::ffff:)/i.test(ip);
async function safeUrl(u) {
  const x = new URL(u);
  if (!/^https?:$/.test(x.protocol)) throw new Error("only http(s) URLs are allowed");
  const a = await dns.lookup(x.hostname, { all: true });
  if (!a.length || a.some((r) => isPriv(r.address))) throw new Error("that address is not allowed");
  return x;
}
async function fetchPage(u) {
  let url = u;
  for (let i = 0; i < 4; i++) {
    const x = await safeUrl(url);
    const r = await fetch(x, {
      redirect: "manual", signal: AbortSignal.timeout(15000),
      headers: { "user-agent": "Mozilla/5.0 (compatible; ScoutBot/1.0)", accept: "text/html,*/*" }
    });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { url = new URL(r.headers.get("location"), x).href; continue; }
    if (!r.ok) throw new Error("HTTP " + r.status);
    return (await r.text()).slice(0, 1_500_000);
  }
  throw new Error("too many redirects");
}
function extract(html, selector) {
  const $ = cheerio.load(html);
  $("script,style,noscript,svg,iframe,head").remove();
  const root = selector ? $(selector) : $("body");
  if (!root.length) return [];
  root.find("br").replaceWith("\n");
  root.find("p,div,li,tr,td,th,h1,h2,h3,h4,h5,h6,section,article,option,dt,dd").after("\n");
  const out = [];
  for (const raw of root.text().split("\n")) {
    const l = raw.replace(/\s+/g, " ").trim().slice(0, 300);
    if (l && l !== out[out.length - 1]) out.push(l);
  }
  return out.slice(0, 800);
}
const findPrices = (t) => [...new Set((t.match(/(?:₹|Rs\.?|INR|USD|US\$|\$|€|£)\s?\d[\d,]*(?:\.\d+)?(?:\s?\/\s?\w+)?/gi) || []).map((s) => s.replace(/\s+/g, " ")))].slice(0, 25);
async function mail(to, subject, text) {
  if (!RESEND_API_KEY || !FROM_EMAIL || !to) return;
  try {
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM_EMAIL, to, subject, text })
    });
  } catch { }
}
function md(s) {
  const out = []; let list = false; const inl = (t) => t.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  for (const raw of String(s).split("\n")) {
    const l = esc(raw.trimEnd());
    if (/^\s*[-*] /.test(raw)) { if (!list) { out.push("<ul>"); list = true; } out.push("<li>" + inl(l.replace(/^\s*[-*] /, "")) + "</li>"); continue; }
    if (list) { out.push("</ul>"); list = false; }
    if (/^### /.test(raw)) out.push("<h3>" + inl(l.slice(4)) + "</h3>");
    else if (/^## /.test(raw)) out.push("<h2>" + inl(l.slice(3)) + "</h2>");
    else if (/^# /.test(raw)) out.push("<h1>" + inl(l.slice(2)) + "</h1>");
    else if (l.trim()) out.push("<p>" + inl(l) + "</p>");
  }
  if (list) out.push("</ul>");
  return out.join("\n");
}

/* ---------- the watcher: plain code, no AI ---------- */
async function checkWatch(w) {
  try {
    const lines = extract(await fetchPage(w.url), w.selector);
    if (!lines.length) throw new Error(w.selector ? "selector matched nothing" : "no readable text (page may be JavaScript-rendered)");
    const text = lines.join("\n"), hash = createHash("sha1").update(text).digest("hex"), prices = findPrices(text);
    let change = null;
    if (w.hash && w.hash !== hash) {
      const old = (w.snapshot || "").split("\n"), oldSet = new Set(old), newSet = new Set(lines);
      change = {
        added: lines.filter((l) => !oldSet.has(l)).slice(0, 30), removed: old.filter((l) => !newSet.has(l)).slice(0, 30),
        old_prices: JSON.parse(w.prices || "[]"), new_prices: prices
      };
      await q("INSERT INTO changes(id,watch_id,added,removed,old_prices,new_prices) VALUES($1,$2,$3,$4,$5,$6)",
        [randomUUID(), w.id, JSON.stringify(change.added), JSON.stringify(change.removed), JSON.stringify(change.old_prices), JSON.stringify(prices)]);
      await mail(w.notify_email, `Scout: ${w.name} changed`,
        `${w.name} (${w.url}) changed.\n\nAdded:\n${change.added.map((x) => "+ " + x).join("\n")}\n\nRemoved:\n${change.removed.map((x) => "- " + x).join("\n")}\n\nPrices before: ${change.old_prices.join(", ") || "none"}\nPrices now: ${prices.join(", ") || "none"}`);
    }
    await q("UPDATE watches SET snapshot=$1,hash=$2,prices=$3,last_checked=now(),last_status='ok' WHERE id=$4", [text, hash, JSON.stringify(prices), w.id]);
    return { status: w.hash ? (change ? "changed" : "unchanged") : "baseline saved", prices, preview: lines.slice(0, 8), change };
  } catch (e) {
    await q("UPDATE watches SET last_checked=now(), last_status=$1 WHERE id=$2", ["error: " + e.message, w.id]);
    return { status: "error", error: e.message };
  }
}
let busy = false;
async function tick() {
  if (busy) return; busy = true;
  try {
    const due = await q("SELECT * FROM watches WHERE NOT paused AND (last_checked IS NULL OR last_checked + (interval_hours * interval '1 hour') <= now()) LIMIT 10");
    for (const w of due) await checkWatch(w);
  } catch (e) { console.error("tick failed", e.message); } finally { busy = false; }
}

/* ---------- MCP ---------- */
function buildMcp() {
  const s = new McpServer({ name: "scout", version: "1.0.0" });
  const ok = (o) => ({ content: [{ type: "text", text: typeof o === "string" ? o : JSON.stringify(o, null, 2) }] });
  const getW = async (id) => { const [w] = await q("SELECT * FROM watches WHERE id=$1", [id]); if (!w) throw new Error("watch not found"); return w; };
  s.tool("add_watch", "Start watching a competitor page (pricing page, plans page, changelog, product page). The app checks it on a schedule with plain code and records every change. Returns a baseline preview and the prices it found: read it to confirm the right content was captured, and if not, call update_watch with a CSS selector (e.g. '#pricing' or '.plan-card').",
    {
      name: z.string().describe("Competitor or page name"), url: z.string().describe("Full https URL"), selector: z.string().optional().describe("Optional CSS selector to watch only part of the page"),
      interval_hours: z.number().default(24).describe("How often to check, min 1"), notify_email: z.string().optional(),
    },
    async (a) => {
      await safeUrl(a.url);
      const id = randomUUID().slice(0, 8);
      await q("INSERT INTO watches(id,name,url,selector,interval_hours,notify_email) VALUES($1,$2,$3,$4,$5,$6)",
        [id, a.name, a.url, (a.selector || "").trim(), Math.max(1, Math.round(a.interval_hours)), a.notify_email || ""]);
      return ok({ id, dashboard: BASE_URL + "/", ...(await checkWatch(await getW(id))) });
    });
  s.tool("list_watches", "List all watched pages with status, last check time and the prices currently seen.", {},
    async () => ok((await q("SELECT id,name,url,selector,interval_hours,paused,last_checked,last_status,prices FROM watches ORDER BY created")).map((w) => ({ ...w, prices: JSON.parse(w.prices || "[]") }))));
  s.tool("update_watch", "Change a watch: selector, interval, email, name or pause/resume. Changing the url or selector re-baselines the page.",
    { id: z.string(), name: z.string().optional(), url: z.string().optional(), selector: z.string().optional(), interval_hours: z.number().optional(), notify_email: z.string().optional(), paused: z.boolean().optional() },
    async (a) => {
      const w = await getW(a.id); const url = a.url ?? w.url, sel = (a.selector ?? w.selector ?? "").trim();
      if (a.url) await safeUrl(a.url);
      const reset = url !== w.url || sel !== (w.selector || "");
      await q("UPDATE watches SET name=$1,url=$2,selector=$3,interval_hours=$4,notify_email=$5,paused=$6,hash=CASE WHEN $7 THEN NULL ELSE hash END,snapshot=CASE WHEN $7 THEN NULL ELSE snapshot END WHERE id=$8",
        [a.name ?? w.name, url, sel, Math.max(1, Math.round(a.interval_hours ?? w.interval_hours)), a.notify_email ?? w.notify_email, a.paused ?? w.paused, reset, a.id]);
      return ok(reset ? await checkWatch(await getW(a.id)) : "updated");
    });
  s.tool("check_now", "Check one watch (or all if no id) right now instead of waiting for the schedule.", { id: z.string().optional() },
    async ({ id }) => {
      const ws = id ? [await getW(id)] : await q("SELECT * FROM watches WHERE NOT paused"); const out = [];
      for (const w of ws) { const r = await checkWatch(w); out.push({ id: w.id, name: w.name, ...r }); } return ok(out);
    });
  s.tool("recent_changes", "Get detected changes (added/removed lines and price moves) for writing a competitor briefing.",
    { days: z.number().default(14), watch_id: z.string().optional() },
    async ({ days, watch_id }) => ok((await q(`SELECT c.at,c.added,c.removed,c.old_prices,c.new_prices,w.name,w.url FROM changes c JOIN watches w ON w.id=c.watch_id
      WHERE c.at > now() - make_interval(days => $1::int) AND ($2::text IS NULL OR c.watch_id=$2) ORDER BY c.at DESC LIMIT 100`, [Math.round(days), watch_id || null]))
      .map((c) => ({ ...c, added: JSON.parse(c.added), removed: JSON.parse(c.removed), old_prices: JSON.parse(c.old_prices), new_prices: JSON.parse(c.new_prices) }))));
  s.tool("publish_briefing", "Publish a competitor briefing you wrote (markdown: #, ##, - bullets, **bold**) to a live public page. Returns the link.",
    { title: z.string(), markdown: z.string() },
    async (a) => {
      const id = randomUUID().slice(0, 8); await q("INSERT INTO briefings(id,title,body) VALUES($1,$2,$3)", [id, a.title, a.markdown]);
      return ok({ id, live_page: `${BASE_URL}/b/${id}`, dashboard: BASE_URL + "/" });
    });
  s.tool("remove_watch", "Stop watching a page and delete its history.", { id: z.string() },
    async ({ id }) => { await q("DELETE FROM changes WHERE watch_id=$1", [id]); await q("DELETE FROM watches WHERE id=$1", [id]); return ok("removed"); });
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

const page = (title, body) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{--bg:#fff;--t:#111;--m:#666}@media(prefers-color-scheme:dark){:root{--bg:#141418;--t:#eee;--m:#999}}
body{font:17px/1.6 system-ui;background:var(--bg);color:var(--t);max-width:680px;margin:40px auto;padding:0 18px}.m{color:var(--m);font-size:14px}</style>${body}`;
app.get("/b/:id", w(async (req, res) => {
  const [b] = await q("SELECT * FROM briefings WHERE id=$1", [req.params.id]);
  if (!b) return res.status(404).send("Not found");
  res.send(page(b.title, `<h1>${esc(b.title)}</h1><p class=m>Published ${new Date(b.created).toDateString()} · Scout competitor briefing</p>${md(b.body)}`));
}));
app.get("/sandbox/:slug", w(async (req, res) => {
  const [r] = await q("SELECT body FROM sandbox WHERE slug=$1", [req.params.slug]);
  if (!r) return res.status(404).send("Not found");
  const [h, ...rest] = r.body.split("\n");
  res.send(page(h, `<h1>${esc(h)}</h1>${rest.map((l) => "<p>" + esc(l) + "</p>").join("")}<p class=m>Demo competitor page hosted by Scout so you can test change detection.</p>`));
}));

/* ---------- admin (basic auth) ---------- */
app.use((req, res, next) => {
  if (req.path !== "/" && !req.path.startsWith("/api")) return res.status(404).json({ error: "not found" });
  const [u, p] = Buffer.from((req.headers.authorization || "").split(" ")[1] || "", "base64").toString().split(":");
  if (u === ADMIN_USER && p === ADMIN_PASS) return next();
  res.set("WWW-Authenticate", 'Basic realm="Scout"').status(401).send("Login required");
});
app.get("/api/state", w(async (_, res) => {
  const [watches, changes, briefings, sb] = await Promise.all([
    q("SELECT id,name,url,selector,interval_hours,notify_email,paused,last_checked,last_status,prices FROM watches ORDER BY created"),
    q("SELECT c.*, w.name FROM changes c JOIN watches w ON w.id=c.watch_id ORDER BY c.at DESC LIMIT 40"),
    q("SELECT * FROM briefings ORDER BY created DESC"), q("SELECT body FROM sandbox WHERE slug='acme-crm'")]);
  res.json({ watches, changes, briefings, sandbox: sb[0]?.body || "", base: BASE_URL });
}));
app.put("/api/watches/:id", w(async (req, res) => {
  const b = req.body, sel = (b.selector || "").trim();
  try { await safeUrl(b.url); } catch (e) { return res.status(400).json({ error: e.message }); }
  await q(`UPDATE watches SET name=$1,url=$2,selector=$3,interval_hours=$4,notify_email=$5,
    hash=CASE WHEN url<>$2 OR COALESCE(selector,'')<>$3 THEN NULL ELSE hash END,
    snapshot=CASE WHEN url<>$2 OR COALESCE(selector,'')<>$3 THEN NULL ELSE snapshot END WHERE id=$6`,
    [b.name, b.url, sel, Math.max(1, parseInt(b.interval_hours) || 24), b.notify_email || "", req.params.id]);
  res.json({ ok: true });
}));
app.post("/api/watches/:id/check", w(async (req, res) => {
  const [x] = await q("SELECT * FROM watches WHERE id=$1", [req.params.id]);
  res.json(x ? await checkWatch(x) : { error: "not found" });
}));
app.post("/api/watches/:id/pause", w(async (req, res) => { await q("UPDATE watches SET paused=$1 WHERE id=$2", [!!req.body.paused, req.params.id]); res.json({ ok: true }); }));
app.delete("/api/watches/:id", w(async (req, res) => {
  await q("DELETE FROM changes WHERE watch_id=$1", [req.params.id]); await q("DELETE FROM watches WHERE id=$1", [req.params.id]); res.json({ ok: true });
}));
app.post("/api/changes/seen", w(async (_, res) => { await q("UPDATE changes SET seen=true"); res.json({ ok: true }); }));
app.put("/api/briefings/:id", w(async (req, res) => { await q("UPDATE briefings SET title=$1,body=$2 WHERE id=$3", [req.body.title, req.body.body, req.params.id]); res.json({ ok: true }); }));
app.delete("/api/briefings/:id", w(async (req, res) => { await q("DELETE FROM briefings WHERE id=$1", [req.params.id]); res.json({ ok: true }); }));
app.put("/api/sandbox/:slug", w(async (req, res) => { await q("UPDATE sandbox SET body=$1 WHERE slug=$2", [String(req.body.body || ""), req.params.slug]); res.json({ ok: true }); }));

app.get("/", (_, res) => res.send(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>Scout</title>
<style>:root{--bg:#f6f6fb;--c:#fff;--t:#111;--m:#666;--l:#ddd}@media(prefers-color-scheme:dark){:root{--bg:#111;--c:#1c1c22;--t:#eee;--m:#999;--l:#333}}
body{font:15px system-ui;background:var(--bg);color:var(--t);max-width:860px;margin:0 auto;padding:20px}
.card{background:var(--c);border:1px solid var(--l);border-radius:12px;padding:16px;margin:12px 0}
input,textarea{width:100%;box-sizing:border-box;padding:7px;margin:3px 0 8px;border:1px solid var(--l);border-radius:6px;background:var(--bg);color:var(--t);font:inherit}
.g{display:grid;grid-template-columns:1fr 1fr;gap:0 12px;margin-top:8px}button{padding:7px 12px;border-radius:8px;border:0;background:#4f46e5;color:#fff;cursor:pointer;margin:2px 6px 2px 0}
button.x{background:#b91c1c}button.o{background:#64748b}.tag{font-size:12px;padding:2px 8px;border-radius:99px;background:var(--l)}.new{background:#f59e0b;color:#000}
label,small{font-size:12px;color:var(--m)}.add{color:#16a34a}.rem{color:#dc2626}h2{margin-top:30px}</style>
<h1>Scout</h1><p style="color:var(--m)">Competitor pages Claude set up. Scout checks them on schedule and records every change. Edit anything.</p><div id=app>Loading…</div>
<script>
const E=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const J=(m,u,b)=>fetch(u,{method:m,headers:{'content-type':'application/json'},body:b&&JSON.stringify(b)});
const ago=t=>t?new Date(t).toLocaleString():'never';
const F=(k,v,l)=>'<div><label>'+l+'</label><input data-k="'+k+'" value="'+E(v)+'"></div>';
const D=(a,c,s)=>a.map(x=>'<div class="'+c+'">'+s+' '+E(x)+'</div>').join('');
let SB='';
async function load(){const d=await (await fetch('/api/state')).json();SB=d.sandbox;
const ws=d.watches.map(w=>'<div class=card data-id="'+w.id+'"><b>'+E(w.name)+'</b> <span class=tag>'+(w.paused?'paused':'active')+'</span> <span class=tag>'+E(w.last_status||'pending')+'</span><br><small>Last checked '+ago(w.last_checked)+' · prices seen: '+E(JSON.parse(w.prices||'[]').join(', ')||'none')+'</small>'+
'<div class=g>'+F('name',w.name,'Name')+F('url',w.url,'Page URL')+F('selector',w.selector,'CSS selector (optional)')+F('interval_hours',w.interval_hours,'Check every (hours)')+F('notify_email',w.notify_email,'Email alerts to')+'</div>'+
'<button onclick="wsave(this)">Save</button><button class=o onclick="wcheck(this)">Check now</button><button class=o onclick="wpause(this,'+(w.paused?0:1)+')">'+(w.paused?'Resume':'Pause')+'</button><button class=x onclick="wdel(this)">Delete</button></div>').join('');
const ch=d.changes.map(c=>'<div class=card><b>'+E(c.name)+'</b> '+(c.seen?'':'<span class="tag new">new</span> ')+'<small>'+ago(c.at)+'</small>'+
(JSON.parse(c.old_prices).join()!==JSON.parse(c.new_prices).join()?'<div><small>Prices:</small> '+E(JSON.parse(c.old_prices).join(', ')||'none')+' → <b>'+E(JSON.parse(c.new_prices).join(', ')||'none')+'</b></div>':'')+
D(JSON.parse(c.added),'add','+')+D(JSON.parse(c.removed),'rem','−')+'</div>').join('');
const bs=d.briefings.map(b=>'<div class=card data-id="'+b.id+'"><a href="/b/'+b.id+'" target=_blank>live page</a><input data-k=title value="'+E(b.title)+'"><textarea rows=7>'+E(b.body)+'</textarea><button onclick="bsave(this)">Save</button><button class=x onclick="bdel(this)">Delete</button></div>').join('');
document.getElementById('app').innerHTML='<h2>Watching</h2>'+(ws||'<p>Nothing yet. Ask Claude to watch a competitor page.</p>')+
'<h2>Changes <button class=o onclick="seen()">Mark all read</button></h2>'+(ch||'<p>No changes detected yet.</p>')+
'<h2>Briefings</h2>'+(bs||'<p>Ask Claude to publish a briefing from recent changes.</p>')+
'<h2>Demo competitor page</h2><div class=card><small>Public page at <a href="/sandbox/acme-crm" target=_blank>/sandbox/acme-crm</a>. Watch it with Claude, change a price here, then Check now to see detection work.</small><textarea id=sb rows=6>'+E(SB)+'</textarea><button onclick="ssave(this)">Save demo page</button></div>'}
const card=b=>b.closest('.card');
async function wsave(b){const c=card(b),v={};c.querySelectorAll('[data-k]').forEach(x=>v[x.dataset.k]=x.value);b.textContent='Saving…';const r=await J('PUT','/api/watches/'+c.dataset.id,v);b.textContent=r.ok?'Saved ✓':'Invalid URL';setTimeout(load,800)}
async function wcheck(b){const c=card(b);b.textContent='Checking…';b.disabled=true;await J('POST','/api/watches/'+c.dataset.id+'/check');load()}
async function wpause(b,p){await J('POST','/api/watches/'+card(b).dataset.id+'/pause',{paused:!!p});load()}
async function wdel(b){if(confirm('Stop watching this page?')){const c=card(b);c.remove();await J('DELETE','/api/watches/'+c.dataset.id)}}
async function seen(){await J('POST','/api/changes/seen');load()}
async function bsave(b){const c=card(b);await J('PUT','/api/briefings/'+c.dataset.id,{title:c.querySelector('[data-k=title]').value,body:c.querySelector('textarea').value});b.textContent='Saved ✓'}
async function bdel(b){if(confirm('Delete briefing?')){const c=card(b);c.remove();await J('DELETE','/api/briefings/'+c.dataset.id)}}
async function ssave(b){await J('PUT','/api/sandbox/acme-crm',{body:document.getElementById('sb').value});b.textContent='Saved ✓'}
load();
</script>`));

app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: "server error" }); });
setInterval(tick, 60_000); tick();
app.listen(PORT, () => console.log("Scout on " + PORT));