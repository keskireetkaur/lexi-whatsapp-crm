# Launch guide

Follow this once, in order, before real customers use the CRM.

## 1. What you need
- A server that stays on all the time and runs Node.js 22.9 or newer (any VPS or app host). QR-linked numbers hold a live WhatsApp connection, so a "serverless" host that sleeps will not work.
- A hosted Postgres database. Neon is already what you use; it keeps backups for you (see section 6).
- A domain name with HTTPS (most hosts give you this).
- A disk that survives restarts for `MEDIA_DIR` (downloaded photos, documents and voice notes).

## 2. Settings (environment variables)
Set these on the host (or in `apps/api/.env` if the host has a file). Never share or commit them.

| Setting | Value |
|---|---|
| `NODE_ENV` | `production` (turns on Secure cookies and strict transport security) |
| `DATABASE_URL` | your hosted Postgres connection string |
| `WHATSAPP_PROVIDER` | `baileys` (QR-linked numbers) or `meta` |
| `SESSION_ENCRYPTION_KEY` | for `baileys`: 64 hex characters from `npm run gen-key`. **Keep a copy somewhere safe. If it is lost, every number must be linked again with a QR scan.** |
| `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` | real values (the app refuses to start in production with the demo ones) |
| `TRUST_PROXY` | `true` if the host or a proxy sits in front of the app, otherwise the rate limit and login protection treat everyone as one visitor |
| `RATE_LIMIT_PER_MIN` | optional, default 3000 requests per visitor per minute. `0` switches it off |
| `MEDIA_DIR` | path on the persistent disk |

When the app starts it prints a warning for any unsafe or surprising setting. Read them.

## 3. First start
```bash
npm install
npm run build -w apps/api
npm run db:migrate         # safe to run again, only adds what is missing
npm run create-admin       # first admin account (once)
npm run start -w apps/api  # on a host, this is the start command
```
Check `https://your-domain/health` and `https://your-domain/health/db`.

## 4. Link the real numbers
Sign in as admin, open **Settings, WhatsApp numbers** and link each number (QR scan, or Meta details). Send a test message to each number and confirm it appears in the Inbox and that a reply arrives on the phone.

## 5. Set up the team
Open **Settings, Team** and add each person, with a temporary password. Ask everyone to change it under **Settings, General** and set their `@username`. Review **Settings, Alerts and priority** (how long before unanswered chats alert).

## 6. Backups
- **Neon:** it keeps history for you and can restore to an earlier moment or into a new branch (Neon console, your project, Backup and restore). Check how many days your plan keeps.
- **Your own copy, as often as you like:** `npm run backup` saves the database to `apps/api/backups/` (and copies the media folder). It needs the PostgreSQL tools (`pg_dump`) installed. It never deletes or changes anything. Move the files off the server.
- **Restore:** create a NEW empty database, then
  `npm run restore -- backups/lexi-<date>.dump "<new-empty-database-url>"`
  It refuses to run on a database that already has tables, so it can never overwrite live data. When it finishes it prints row counts; check them, then point `DATABASE_URL` at the new database.
- Also keep safe copies of `.env` (especially `SESSION_ENCRYPTION_KEY`).
- Do a practice restore before launch. A backup you have never restored is a guess.

## 7. Before you tell the team to start
- [ ] `NODE_ENV=production` and no warnings at startup you do not understand
- [ ] HTTPS works and the padlock shows
- [ ] Every number linked and a real message received and answered
- [ ] Admin password changed from any temporary one; everyone has their own login
- [ ] One backup taken and one practice restore done
- [ ] `SESSION_ENCRYPTION_KEY` and `.env` copied somewhere safe
