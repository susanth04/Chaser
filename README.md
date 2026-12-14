# Chaser: Claude reads your invoices, the app chases the money

No AI inside. Claude (the customer's own plan) extracts invoice data and writes the reminder emails.
Chaser stores them, hosts a public client pay page, sends reminders on schedule, and lets a human edit everything.

## Claude's tools (MCP)
`create_invoice`, `list_invoices`, `add_reminders`, `mark_paid`

## Deploy (Render + Neon Postgres)
Env vars: `DATABASE_URL`, `ADMIN_USER`, `ADMIN_PASS`, `MCP_TOKEN`, `BASE_URL` (your https URL), `UPI_ID`,
optional `RESEND_API_KEY` + `FROM_EMAIL` (without them, reminders show as "due" in the dashboard).
Free Render sleeps when idle: ping `/health` every 5-10 min (UptimeRobot / cron-job.org).

## Connect to Claude
Settings → Connectors → Add custom connector → `https://YOUR-APP/mcp/YOUR_MCP_TOKEN` (sign-in: None).
If the connector was last set up for another version, remove and re-add it so Claude refreshes the tools.

## Demo prompt
"Read this invoice and save it in Chaser. Use the client's email if it's on there. Schedule 4 reminders: 3 days before the due date (friendly), on the due date (polite but clear), 7 days after (firm), and 14 days after (final notice). Write each email yourself, short and professional. Sign off with my name."
Then: open the dashboard, edit a reminder and Save, open the client page, set a reminder date to today to watch it turn "due",
and finally ask Claude to "mark invoice <id> as paid".

The old Scout (competitor watcher) version is kept in `extras/` and needs `npm i cheerio` to run.