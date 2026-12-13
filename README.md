# CampusLink

**Live test site:** https://campuslink-delta.vercel.app (pages on Vercel, API and database on Render; free plans, so data resets when the server restarts).

Online group study rooms for students in different places. Create or join a room, study together over video, chat, shared notes and shared links, and get a reminder before the session starts. Works on phones and can be installed to the home screen.

Built for the software engineering group project: a working system that solves a real campus problem, with a database, external services and automated tests.

## Core features

| # | Feature | Where it lives |
|---|---------|----------------|
| 1 | Accounts: register with a 6-digit email code (OTP), password reset, settings, delete account | `src/routes/auth.js`, `src/routes/me.js` |
| 2 | Study rooms: create, search, join, leave, seat limits, lock, remove people | `src/routes/rooms.js` |
| 3 | Live session: video, real-time chat, who is online | `public/app.js`, Socket.IO in `src/app.js` |
| 4 | Shared notes and shared resource links | `/api/rooms/:id/notes`, `/resources` |
| 5 | Email and SMS reminders before a session | `src/reminders.js`, `src/mailer.js`, `src/notifier.js` |
| 6 | Safety: report messages and rooms, admin review, suspend accounts | `src/routes/admin.js` |

**Low-data and phone design:** video never starts by itself, rooms can default to audio only, the app installs to the home screen and caches its files, and on phones the video call opens in a new tab or the Jitsi app, which works better than embedding.

## External services

- **Jitsi Meet** for video.
- **Africa's Talking** SMS API for reminders (free sandbox available).
- **Any SMTP provider** for verification, reset and reminder emails.

With no keys set, SMS and email are printed to the console, so the app runs anywhere for development.

## Run it

Requires Node.js 22.13 or newer and a PostgreSQL database (Supabase works well; for local trials an in-process copy is used when `DATABASE_URL` is not set).

```bash
npm install
cp .env.example .env      # optional for local use
npm start                 # http://localhost:3000
```

In development the 6-digit verification code is printed in the terminal where the server runs. Open two browsers, create two accounts, enter the codes shown there, make a room in one and join from the other.

To try the admin tools, set `ADMIN_EMAILS=you@example.com` in `.env`, register with that address and verify it.

**Putting it online for all students:** read [DEPLOY.md](DEPLOY.md). It covers hosting, email, a domain, video, backups and a launch checklist.

## Tests

```bash
npm test
```

36 automated tests (Node's built-in runner) cover: registration rules and consent, email OTP verification (expiry, attempt limit, resend), password reset, school-email restriction, login lockout and rate limits, cross-site request blocking, security headers, rooms (seat limits, locking, removing people, search), access control, reminders (channels, no duplicates, retries), real-time chat/notes/presence between connected users, reports and admin actions, bans, data export and account deletion, database upgrades and row level security.

## How it is built

```
Phone or desktop browser (HTML, CSS, vanilla JS, installable web app)
   |  REST (JSON)            |  WebSocket (Socket.IO)
   v                         v
Express app  ------------ chat, notes, presence
   |
   +-- PostgreSQL (Supabase), versioned migrations, row level security, provider backups
   +-- Reminder scheduler (every 60 s) --> Africa's Talking SMS + SMTP email
   +-- Jitsi Meet (video, in the browser)
```

Data model: `users`, `rooms`, `members`, `messages`, `resources`, `notes`, `reminders`, `tokens`, `reports`, `room_blocks` (see `src/db.js`).

Security in place: bcrypt passwords, `httpOnly` secure login cookie, mandatory email OTP verification before login (HMAC-hashed codes, 10-minute expiry, 5 tries, rate-limited resend), per-account login lockout, rate limits per user, cross-site request blocking, Content-Security-Policy and other headers, parameterised queries, user text always rendered as text, only `http(s)` links accepted, secret random video room names shown only to members, chat flood guard, and one-time hashed email tokens.

Privacy: privacy notice and terms pages, consent at sign-up, data download, account deletion.

## Known limitations (good material for your risk register)

- **Video embedding:** the public `meet.jit.si` limits embedded sessions on desktop. Use your own Jitsi or JaaS for unlimited embedded video (see DEPLOY.md).
- **One app server.** Data is in PostgreSQL, so restarts never lose it. Not load-tested beyond a campus pilot.
- **Notes** are last-write-wins. A CRDT library such as Yjs would fix simultaneous typing.
- **Login lockout counters** live in memory and reset when the server restarts.
- **The privacy notice has a contact placeholder** that the team must fill in, and the school's rules on student data must be checked before launch.
- The `Dockerfile` has not been built on a machine with Docker yet.

## Ideas for later sprints

- File uploads (past questions, slides) instead of links only
- Recurring rooms ("every Tuesday 8 pm")
- A shared whiteboard
- Push notifications instead of email and SMS
- Faculty or lecturer view and course-wide rooms
- Moving to PostgreSQL

## Project layout

```
src/            server code (app, routes, database, reminders, email, SMS)
public/         the web app, privacy and terms pages, icons, manifest, service worker
test/           automated tests
DEPLOY.md       going live checklist
Dockerfile, docker-compose.yml, render.yaml   deployment files
```
