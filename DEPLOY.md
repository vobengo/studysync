# Putting CampusLink online for every student

This guide takes you from the code to a live website that students can open on their phones.

## What you need

| Thing | Why | Cost |
|-------|-----|------|
| A host that runs Node.js **with a persistent disk** | Runs the app and keeps the database safe | Paid, a few dollars a month (Render "starter", Railway, Fly.io, or a small VPS) |
| An email service (SMTP) | Verification codes, password reset and reminder emails | Free tiers exist (Brevo, Resend, Mailgun) |
| A web address (domain) | Students trust a clear address. Ask your school IT office whether you can have something like `campuslink.yourschool.edu.gh` | Free from the school, or about $10 a year |
| *(optional)* Africa's Talking account | SMS reminders | Pay per SMS |
| *(optional)* Your own Jitsi server or an 8x8 JaaS account | Reliable video inside the page | See "Video" below |

The free hosting plans lose the database whenever the app restarts. Do not use them for real students.

## Option A: Render (easiest)

1. Push this code to GitHub.
2. On render.com choose **New, Blueprint**, pick your repo. It reads `render.yaml`, which sets up a 1 GB persistent disk at `/data`.
3. Fill in the settings it asks for (see the table below). `JWT_SECRET` is generated for you.
4. When it is live, open the address Render gives you, then set `BASE_URL` to the final public `https://` address and redeploy.
5. Add your own domain under the service's **Custom Domains**. HTTPS is automatic.

## Option B: Any server with Docker

```bash
git clone <your repo> && cd <your repo folder>
cp .env.example .env        # fill it in, see the table below
docker compose up -d
```

The database and backups live in the `campuslink-data` volume. Put a reverse proxy in front for HTTPS. With Caddy, the whole config is:

```
campuslink.yourschool.edu.gh {
    reverse_proxy localhost:3000
}
```

Set `TRUST_PROXY=1` in `.env` so the app sees the real visitor address.

> The `Dockerfile` and `docker-compose.yml` were written but not built on a machine with Docker yet. The same steps (`npm ci --omit=dev`, then start with production settings) were run by hand and worked. If your first build fails, fix it and note it down for the next person.

## Option C: Plain Node on a server

```bash
npm ci --omit=dev
NODE_ENV=production npm start      # use systemd or pm2 to keep it running
```

Needs Node 22.13 or newer.

## Settings

Put these in the host's environment variables (or `.env` for Docker). `.env.example` explains every one.

| Setting | Required? | What it does |
|---------|-----------|--------------|
| `NODE_ENV=production` | Yes | Turns on secure cookies and strict mode |
| `JWT_SECRET` | Yes | Signs login cookies. Long random string. Changing it signs everyone out |
| `BASE_URL` | Yes | Your public `https://` address. Email links are built from it |
| `DB_PATH` | Yes on hosts | Put it on the persistent disk, e.g. `/data/campuslink.db` |
| `ADMIN_EMAILS` | Yes | Team admins. They must verify their email before the Admin button appears |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Yes | Email sending. Without it students never receive their verification code and cannot log in |
| `TRUST_PROXY=1` | Behind a proxy | Real visitor addresses and https detection |
| `ALLOWED_EMAIL_DOMAINS` | No | e.g. `aamusted.edu.gh` to allow school emails only. Leave empty to let any student join |
| `AT_USERNAME`, `AT_API_KEY` | No | SMS reminders. Use `sandbox` to test |
| `JITSI_DOMAIN` | No | Video server. Default `meet.jit.si` |
| `BACKUP_EVERY_HOURS`, `BACKUP_KEEP` | No | Defaults: every 24 h, keep 14 |

When the app starts it prints warnings for anything important that is missing.

## Email

Any SMTP service works. With Brevo, for example: create a free account, add and verify your sending address or domain, create an SMTP key, then set `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_USER` and `SMTP_PASS` from the key, and `MAIL_FROM`.

**Render free plan:** it blocks outbound SMTP on ports 25, 465 and 587, so email fails with `Connection timeout`. Use `SMTP_PORT=2525` (Brevo supports it) or upgrade to a paid instance. The free plan also wipes the database on every restart and sleeps when idle, so use it for testing only.

Send yourself a test: register a new account and check that the verification email arrives, and that it does not land in spam. Using a domain you control with proper SPF/DKIM records (your email service shows you how) makes this much more reliable.

## Video

The public `meet.jit.si` server is fine for "Join video call" (opens in a new tab or the Jitsi app, which is what phones use). It limits video **embedded in the page** on desktop, so for a campus-wide launch pick one:

- **Self-host Jitsi** on a separate server (it needs real bandwidth and CPU, plan for a dedicated machine), then set `JITSI_DOMAIN` to it.
- **Use 8x8 JaaS** (Jitsi as a Service) and set `JITSI_DOMAIN` to the domain it gives you.
- **Do nothing:** students still get video through the new-tab button.

Video traffic never goes through the CampusLink server, so it does not slow down chat.

## Backups

- The app writes a consistent copy of the database every 24 hours next to it (`backups/` folder) and keeps the last 14.
- **That folder is on the same disk.** If the disk is lost, so are the backups. Copy them elsewhere regularly. Example with a cron job on the server:

  ```bash
  0 3 * * *  rclone copy /data/backups remote:campuslink-backups
  ```

- Make a backup by hand any time: `npm run backup`.
- **To restore:** stop the app, delete `campuslink.db`, `campuslink.db-wal` and `campuslink.db-shm`, copy the chosen backup to `campuslink.db`, start the app.
- Test a restore once before launch, not after a disaster.

## Keeping an eye on it

- `GET /api/health` returns `{"ok":true}` when the app and database are fine. Point a free monitor (UptimeRobot, Better Stack) at it so you get an alert when it is down.
- The server log shows one line per request (no personal data) and admin actions such as bans.
- The Admin page, Overview tab, shows the number of students, rooms, messages and open reports.

## Before you launch: checklist

- [ ] Host has a **persistent disk** and `DB_PATH` points at it
- [ ] `NODE_ENV=production`, strong `JWT_SECRET`, `BASE_URL` is the real `https://` address
- [ ] A test registration receives its verification email (check spam too)
- [ ] Password reset works end to end
- [ ] `ADMIN_EMAILS` set; an admin can open Admin and handle a test report
- [ ] **Edit `public/privacy.html`**: put your team's real contact email where it says `[TEAM: ...]`, and check the text matches what you really do
- [ ] Ask your school's IT or administration whether student data rules require approval or registration before you collect names, emails and phone numbers
- [ ] A backup copy exists **off the server** and you have practised restoring it
- [ ] Uptime monitor pointed at `/api/health`
- [ ] Tried it on at least one cheap Android phone and one iPhone on mobile data
- [ ] Decided who answers reports and how fast (a report nobody reads is worse than no report button)

## Phones

CampusLink works in any phone browser. Students can add it to the home screen:

- **Android (Chrome):** menu, then "Install app" or "Add to Home screen".
- **iPhone (Safari):** Share, then "Add to Home Screen".

The page files are cached after the first visit, so later opens use less data.

## Limits to be honest about

- It runs on **one server with one SQLite database file**. That is fine for hundreds of students chatting at once, but it has **not been load-tested**. If it grows to several thousand daily users, move to PostgreSQL and more than one server.
- Rate limits are per signed-in account (so a whole hostel on one Wi-Fi is not blocked together), and each account is temporarily locked after 8 wrong passwords.
- The wrong-password counter resets if the server restarts.
- Notes are last-write-wins: two people typing at exactly the same moment can overwrite each other.


## Option C: front end on Vercel, back end on Render

Vercel cannot run the server itself (no always-on process, no disk, no WebSockets). It can host the web pages while Render keeps running the API, database and chat.

How it works: `public/vercel.json` tells Vercel to forward `/api/*` and `/socket.io/*` to the Render service. The browser only ever talks to the Vercel address, so the login cookie stays first-party. Live chat and notes use long-polling through Vercel (WebSockets cannot be forwarded), which is a little slower than on Render alone.

1. In Vercel, import the GitHub repo. Under **Settings, General, Root Directory** choose `public`. Framework preset: **Other**. Leave Build Command and Output Directory empty.
2. If your Render address is not `studysync-8ssw.onrender.com`, edit the two `destination` lines in `public/vercel.json`.
3. On Render set: `FRONTEND_ORIGINS=https://your-project.vercel.app`, `BASE_URL=https://your-project.vercel.app` (so emailed links open the Vercel site) and `TRUST_PROXY=2` (so rate limits see each visitor's address and not Vercel's).
4. Redeploy both, then open the Vercel address.

If you add a custom domain on Vercel, add it to `FRONTEND_ORIGINS` as well (comma separated).
