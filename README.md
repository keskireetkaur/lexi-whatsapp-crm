# Lexi WhatsApp CRM

Centralized WhatsApp conversation management for Lexi. See the FRD for scope.

## Safety rule
Nothing in this repo connects to a real WhatsApp number yet. The default provider is `mock`.
Do not delete or change any real WhatsApp account without written approval.

## Requirements
- Node.js 22 or newer
- A free Neon Postgres database (https://neon.com) -- or Docker for a local one

## First-time setup
```bash
npm install
copy .env.example apps\api\.env      # Windows   (Mac/Linux: cp .env.example apps/api/.env)
```
Then open `apps/api/.env` and replace the `DATABASE_URL` line with your Neon connection string.
**The .env file is secret. Never share it, commit it, or paste it into chats.**

```bash
npm run db:migrate     # creates all tables (safe to run again; it skips what is done)
npm run create-admin   # asks for email, name, password and creates the first admin
npm run dev            # starts the API on http://localhost:3001
```
Check: http://localhost:3001/health and http://localhost:3001/health/db

**Going live?** Follow `LAUNCH.md` (settings, backups, restore, checklist).

## Login and roles (Batch 0.3)
Roles: `admin` (everything), `manager` (view users, later reassign conversations), `agent` (day-to-day work).

| Endpoint | Who | What |
|---|---|---|
| POST /auth/login | anyone | log in (sets a secure cookie) |
| POST /auth/logout | anyone | log out |
| GET /auth/me | logged in | who am I |
| POST /auth/change-password | logged in | change own password |
| GET /users | admin, manager | list employees |
| POST /users | admin | create an employee |
| PATCH /users/:id | admin | change name, role, or active/inactive |
| POST /users/:id/reset-password | admin | set a new password |

Try it in PowerShell (the server must be running):
```powershell
$body = @{ email = 'you@example.com'; password = 'your-password' } | ConvertTo-Json
Invoke-RestMethod -Uri http://localhost:3001/auth/login -Method Post -ContentType 'application/json' -Body $body -SessionVariable s
Invoke-RestMethod -Uri http://localhost:3001/auth/me -WebSession $s
```

## WhatsApp webhook (Batch 1.1)
`GET /webhooks/whatsapp` answers WhatsApp's one-time ownership check.
`POST /webhooks/whatsapp` receives messages and status updates: it checks the signature, saves the raw
event in `webhook_events` (identical resends are ignored) and answers right away.
Turning saved events into customers and messages is Batch 1.2 (below).
`GET /webhooks/whatsapp/events` (admin only) shows the latest saved events.

Try it without any real WhatsApp number:
```bash
npm run dev            # window 1
npm run simulate       # window 2: sends a pretend customer message
```
In production, `WHATSAPP_APP_SECRET` and `WHATSAPP_VERIFY_TOKEN` must be real values (the app refuses to start otherwise).

## Check the code
```bash
npm test
npm run typecheck
```

## Layout
```
apps/api/
  migrations/              SQL files that build the database (run in number order)
  src/
    config.ts              validated environment settings
    app.ts / index.ts      builds and starts the server
    db/                    database connection + migration runner
    modules/
      health/              GET /health, GET /health/db
      auth/                login, sessions, passwords, role checks
      users/               employee management (admin)
      audit/               audit log writer
      whatsapp/            webhook endpoint, signature check, event store, retry worker, provider adapter (mock now)
```

## Optional: local database with Docker
`npm run db:up` starts Postgres on localhost:5432 (default DATABASE_URL matches it).

## Message processing (Batch 1.2)
A background worker (started with the server) takes each saved webhook event, reads it, and creates:
the business number (if new), the customer, the conversation and the message, all in one database
transaction. Repeating an event is safe: already-saved messages are recognised and skipped.

Rules worth knowing:
- Phone numbers are normalised to one form (`+919876543210`), so the same person is always one customer.
- A customer who messages two of our numbers is ONE customer with TWO conversations.
- New customers start at the first active stage (New Lead). Existing names are never overwritten.
- Customer wrote: conversation becomes `new` (first message) or `pending_us`, and unread goes up.
  We wrote: `pending_customer`. History imports and late-arriving old messages never touch unread or status.
- A business number we have not seen before is added automatically as "Unnamed number ..." (status pending)
  so no message is lost. Rename it later.
- If a phone number and a WhatsApp user ID point at two different customers, nothing is merged; a warning is logged.

`GET /webhooks/whatsapp/ingested` (admin only) shows totals and the latest saved messages.

### Database tests (optional)
`npm test` skips the real-database tests. To run them you need a SEPARATE, already-migrated database whose name
contains `test` (they wipe customer/conversation/message tables). Never use your real Neon database:
```bash
# example, local Docker Postgres:  TEST_DATABASE_URL=postgresql://lexi:lexi@localhost:5432/lexi_test
```

## Statuses and media (Batch 1.3)
- **Delivery statuses**: updates for OUR outgoing messages (sent, delivered, read, failed) are applied and only move
  forward (a late "sent" never undoes "read"). A failed message keeps WhatsApp's error text. Updates for messages we
  do not have are logged and skipped (a FRESH update for an unknown message is retried a few times, because it can arrive a moment before we record our own send).
- **Media**: images, documents, audio and video keep their file ID, type and file name.
  `GET /messages/:id/media` (any logged-in employee) fetches the file on demand through the WhatsApp provider.
  With the mock provider it returns a tiny placeholder picture.
- Meta keeps media for a limited time (about 30 days), so copying files to our own storage is a later decision.
- `npm run simulate` can now send text, image or document messages.
- Phone-sent "echo" messages are NOT handled: with the zero-budget direct route, numbers are dashboard-only.

## Sending (Batch 1.4)
| Endpoint | Who | What |
|---|---|---|
| POST /conversations/:id/messages `{"text": "..."}` | any logged-in employee | free-form reply, only inside the 24-hour window |
| POST /conversations/:id/template `{"name": "...", "language": "en", "variables": []}` | any logged-in employee | template message, works outside the window, only if templates are enabled |
| GET /settings/templates | logged in | are templates enabled? |
| PUT /settings/templates `{"enabled": true}` | admin | switch templates on or off |

How a send works: the message is saved as `pending` with the employee who sent it, THEN sent from the number the
conversation belongs to, then marked `sent` (or `failed` with the reason, which stays visible).
Errors: `window_closed` (409, says whether a template is possible), `templates_disabled` (403), `number_disconnected` (409),
`no_phone` (422), `send_failed` (502).
Templates start OFF because Meta charges for them (see the FRD budget rules).
With the mock provider nothing real is ever sent. Use `npm run simulate` with type `status` to fake "delivered" / "read".

## The screen and the WhatsApp connector (Batch 1.4b)
Open http://localhost:3001/app after `npm run dev`. Sign in with your admin account.

- **Inbox**: all numbers in one list (filter by number, status, search). Open a conversation to read it and reply.
  The banner shows whether the 24-hour reply window is open. Ticks show sent / delivered / read / failed.
- **Numbers**: connect a number by pasting Meta's Phone number ID (checked with WhatsApp before saving), re-check, rename.
  Admins also see the Callback URL and Verify token to paste into Meta.
- **Demo tools** (fake mode only, admins): send a fake customer message or image, and fake "delivered" / "read".
- **Connector**: `WHATSAPP_PROVIDER=meta` switches from the fake provider to the real WhatsApp Cloud API
  (`modules/whatsapp/metaProvider.ts`). Nothing else in the app changes.

New endpoints: GET /conversations, GET /conversations/:id, POST /conversations/:id/read,
GET/POST /numbers, GET /numbers/setup, POST /numbers/:id/check, PATCH /numbers/:id, GET /system/info, GET /app.
Not built yet (later batches): who owns a conversation, stages/pipeline, priorities, follow-ups, AI, live push (the screen refreshes every 4 seconds).

### Going live with Meta's free test number (see DEMO.md, part 2)
Set in `apps/api/.env`: `WHATSAPP_PROVIDER=meta`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET` (the real App Secret), and a
`WHATSAPP_VERIFY_TOKEN` of your choice. Restart the server.

## Resolve / reopen (Batch 1.6)
`POST /conversations/:id/status` with `{"action": "resolve"}` or `{"action": "reopen"}` (any logged-in employee, audited).
Reopen sets "Needs reply" if the customer spoke last, "Waiting for customer" if we did. A new customer message reopens a
resolved conversation by itself. The screen shows the exact time the customer last wrote when the 24-hour window is closed.

## QR-linked numbers (Batch Q1 + Q2)

Numbers are linked by scanning a QR code, like WhatsApp Web. This is an **unofficial** connection (it uses WhatsApp's linked-device protocol), so WhatsApp can restrict a number. Get written approval from management first and test on a spare number.

1. `npm run gen-key` and paste the printed line into `apps/api/.env`. Also set `WHATSAPP_PROVIDER=baileys`.
2. `npm run db:migrate` (adds migration 007).
3. `npm run dev`, sign in as admin, open **Numbers**, enter a name and press **Show QR code**.
4. On the phone: WhatsApp, Linked devices, Link a device, scan.

What happens next: the number shows as connected, available history is imported, new messages appear in the shared inbox, and replying from the dashboard marks the chat read for everyone (the customer sees blue ticks). Messages typed on the phone show up too. Opening a chat alone does not mark it read.

Notes: the server must stay running to receive messages. Keep the dashboard on the office network only. Back up `SESSION_ENCRYPTION_KEY`. Link credentials are stored encrypted in the database; media files are saved under `MEDIA_DIR`.

## Customers, stages and the pipeline board (Batch Q3)

- **Pipeline** tab: one column per stage with customer cards. Drag a card to another column to change its stage (recorded with who and when). Filter by number, requirement or search text.
- **Customer panel** (click a card, or press **Customer** in a chat): edit name, company, email and notes; change stage with an optional reason; add or remove requirement tags; see every conversation and the full change history.
- **Admins** can press **Manage stages and tags** to add, rename, reorder, hide or show stages and tags. A stage that still has customers, or the last visible stage, cannot be hidden.
- No new database migration in this batch.
- Priority is still shown but not calculated yet; the rules arrive in the next batch.
