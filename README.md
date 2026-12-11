# Chaser: Claude reads your invoices, the app chases the money

No AI inside. Claude (the customer's own plan) extracts invoice data and writes the reminder emails.
Chaser stores them, hosts the client pay page, sends reminders on schedule, and lets a human edit everything.

## Deploy (Render, free tier)
1. Push this folder to GitHub. New Web Service on render.com, Build `npm install`, Start `npm start`.
2. Env vars: `DATABASE_URL`, `ADMIN_USER`, `ADMIN_PASS`, `MCP_TOKEN` (long random string), `BASE_URL` (your https URL),
   optional `UPI_ID` (e.g. you@upi), optional `RESEND_API_KEY` + `FROM_EMAIL` for real emails.
   (Without Resend, reminders show as "due" in the dashboard.)
3. Create a free Postgres database (neon.tech is simplest: New project, copy the connection string) and set it as `DATABASE_URL`. No disk needed; tables are created automatically.
4. Free Render sleeps after 15 min idle. Optional: ping `https://YOUR-APP/health` every 10 min with a free cron service (cron-job.org) so it stays awake for reviewers.

## Connect to Claude
Settings → Connectors → Add custom connector → URL: `https://YOUR-APP.onrender.com/mcp/YOUR_MCP_TOKEN`

## Demo prompt
"Here's my invoice (attach PDF/photo). Save it in Chaser with 4 reminders: 3 days before due, on due date, +7 days firm, +14 days final. Friendly but clear tone."
Then open the dashboard, edit a reminder, click the client page link.

## Run locally
`npm install && DATABASE_URL=postgres://... MCP_TOKEN=abc npm start` → http://localhost:3000 (demo / demo123), MCP at /mcp/abc