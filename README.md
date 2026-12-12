# Scout: Claude watches your competitors, the app keeps watching after the chat ends

No AI inside. Claude (the customer's own plan) decides what to watch and writes the briefings.
Scout fetches pages on a schedule with plain code, diffs them, records every price/text change,
emails alerts, and hosts public briefing pages. People can edit everything in the dashboard.

## Claude's tools (MCP)
`add_watch`, `list_watches`, `update_watch`, `check_now`, `recent_changes`, `publish_briefing`, `remove_watch`

## Deploy (same Render service + Neon DB as before; just push)
Env vars: `DATABASE_URL`, `ADMIN_USER`, `ADMIN_PASS`, `MCP_TOKEN`, `BASE_URL` (your https URL),
optional `RESEND_API_KEY` + `FROM_EMAIL` for email alerts. Keep it awake by pinging `/health` every 5-10 min.

## Connect to Claude
Settings → Connectors → Add custom connector → `https://YOUR-APP/mcp/YOUR_MCP_TOKEN` (sign-in: None).
If you already added it before, remove and re-add it so Claude picks up the new tools.

## Demo (2 minutes)
1. Claude: "Watch https://YOUR-APP/sandbox/acme-crm as 'Acme CRM', check hourly, and tell me what prices you see."
2. Dashboard: change Starter to ₹799 in "Demo competitor page", Save, then click "Check now" on the watch.
3. Claude: "What changed in the last week? Write a short briefing for my sales team and publish it."
4. Open the live briefing link, then edit its text in the dashboard.

## Limits (be honest in the pitch)
Pages that render prices only with JavaScript return little text. Use a CSS selector, or pick a server-rendered page.
Pages with rotating banners or timestamps cause noisy diffs; narrow them with a selector.
Private/internal addresses are blocked on purpose (SSRF protection).