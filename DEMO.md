# Demo guide

## Part 1: demo with simulated WhatsApp (works offline, no Meta account)
1. `cd D:\LEXI\lexi-whatsapp-crm` then `npm run dev`
2. Open http://localhost:3001/app and sign in with your admin account.
3. Open **Demo tools** (bottom of the left column). Keep the defaults and click **Send as customer**.
   Within about 5 seconds the conversation appears with an unread badge.
4. Click it. Point out: the customer message, the green "Reply window open" banner, the status and the number it came in on.
5. Type a reply and press Enter. Point out: your name on the message and the single tick (sent).
6. Click **Mark my last reply delivered**, then **read**. The ticks turn into two ticks, then blue.
7. Change the Message type to **Image** and send again: a picture appears in the chat.
8. Same phone, but change **Lexi number ID** to `test-number-2` and send. A second conversation appears for the SAME customer
   on a different number (this is the "5 numbers, one customer" idea).
9. Open the **Numbers** tab: show the numbers, the Connect form and the webhook setup values.

What to say: "This runs on simulated WhatsApp messages, using the same message format and security checks as the real one.
The connector for the real WhatsApp API is built; connecting a real number needs your OK on the dashboard-only approach."

## Part 2 (optional): connect Meta's free test number
Not tested by me against real Meta, so do it only if you have time. Needs a Facebook account and a phone with WhatsApp.
1. developers.facebook.com -> create an app (type: Business) -> add the **WhatsApp** product.
2. WhatsApp -> **API Setup**: note the **Phone number ID**, generate the temporary **access token**, and add your own phone
   as a recipient (Meta only lets the test number talk to numbers you add).
3. App settings -> Basic: copy the **App secret**.
4. Give your laptop a public address (free): `cloudflared tunnel --url http://localhost:3001` (or ngrok). Copy the https address.
5. In `apps\api\.env` set:
   ```
   WHATSAPP_PROVIDER=meta
   WHATSAPP_ACCESS_TOKEN=<the token>
   WHATSAPP_APP_SECRET=<the app secret>
   WHATSAPP_VERIFY_TOKEN=some-long-secret-text
   ```
   Restart `npm run dev`.
6. In Meta: WhatsApp -> **Configuration** -> Webhook: Callback URL = `<your https address>/webhooks/whatsapp`,
   Verify token = the same text as above. Click Verify, then subscribe to the **messages** field.
7. In the app: **Numbers** tab -> paste the Phone number ID -> **Check and connect**.
8. From your phone, send a WhatsApp message to the test number. It should appear in the inbox. Reply from the screen.

If the temporary token stops working (they are short-lived), generate a new one and restart the server.
