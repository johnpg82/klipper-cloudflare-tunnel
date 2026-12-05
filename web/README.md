# Klipper Remote: web controller

A small control page for one Klipper printer, served by a Cloudflare Worker in your own account. It shows status, temperatures and the camera, and lets you upload, start, pause, cancel and emergency-stop prints.

It relays requests to your printer through the tunnel set up by `klipper-tunnel` (Part 1 of this repo). Set that up first.

## What it will and won't do

The Worker refuses everything except the specific Moonraker calls the page uses:

- **Read:** print status, temperatures, the G-code file list and file details, webcam info and stream
- **Print control:** upload G-code (including large, compressed, chunked uploads to the klipper-tunnel receiver), start, pause, resume, cancel, emergency stop, firmware restart
- **Delete:** G-code files only
- **Heaters:** set nozzle and bed targets, capped at `MAX_NOZZLE_TEMP` / `MAX_BED_TEMP`
- **Light:** an on/off switch for the printer's light, if you set `LIGHT_LED`
- **During the print:** speed (10–300%), flow (50–150%) and part-fan adjustments
- **Printer macros (opt-in):** roll the belt / clear parts, nudge the first-layer gap, load and unload filament. Only the macros you name are allowed, and the Worker checks the live printer first (no belt moves mid-print, no cold filament loads).
- **Print queue:** queue files and run them back to back with Moonraker's job queue
- **Alerts:** state changes sent to your phone through your own Telegram bot (or ntfy), checked every minute from Cloudflare
- **Spaghetti watch:** while printing, a Workers AI vision model (Llama 3.2 11B Vision) checks a camera snapshot every few minutes; two failures in a row pause the print and send you the picture. Turning it on asks you to accept Meta's license.

It cannot send other G-code, read or change config files (including `printer.cfg`), reboot the host, or restart services. Write requests must carry a header that only this page sends, which blocks forged requests from other websites. Every write is logged with the signed-in email in Workers Logs.

## Setup

### 1. Let the Worker into your printer's hostname

Your printer hostname already has an Access application from Part 1. Give the Worker its own credential:

1. **Zero Trust → Access → Service credentials → Service tokens → Create service token.** Copy the Client ID and Client Secret.
2. Open the printer's Access application and add a policy: **Action: Service Auth**, include **Service Token** = the token you just made.

### 2. Deploy

Click **Deploy to Cloudflare** in the main README and fill in:

| Setting | Value |
|---|---|
| `PRINTER_URL` | Your printer hostname, e.g. `https://printer.example.com` |
| `PRINTER_NAME` | Any name, shown in the title bar |
| `PRINTER_KIND` | `bed`, or `belt` for belt printers (only changes the drawing) |
| `ACCESS_CLIENT_ID` / `ACCESS_CLIENT_SECRET` | The service token from step 1 |
| `MOONRAKER_API_KEY` | Leave empty unless your Moonraker requires an API key |
| `MAX_NOZZLE_TEMP` / `MAX_BED_TEMP` | The highest targets the page may send (defaults 300 / 110) |
| `LIGHT_LED` | Optional. The name of a white `[led NAME]` in your printer config (for example `led`) to show a **Light** on/off switch. The Worker allows `SET_LED` for that LED only. |
| `CLEAR_MACRO` | Optional. A macro that clears finished parts (on IdeaFormer belt printers: `DEMOLDING`). Shows a **Roll belt** button; refused while printing. |
| `GAP_UP_MACRO` / `GAP_DOWN_MACRO` | Optional. Macros that nudge the first-layer gap (IdeaFormer: `Y_Offset_UP` / `Y_Offset_DOWN`). |
| `LOAD_MACRO` / `UNLOAD_MACRO` | Optional. Filament macros. Load is refused unless the nozzle is at least `LOAD_MIN_TEMP` (default 180°), because some printers allow cold extrusion. Both are refused while printing. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (secrets) | Optional, recommended. Phone alerts through your own Telegram bot: print started, finished, paused, failed, Klipper shutdowns, printer offline, and spaghetti snapshots as photos. Set both with `scripts/telegram-setup.sh`. |
| `TELEGRAM_COMMANDS` | Optional. `on` (default when the Telegram secrets and KV are set) lets you control the printer from your Telegram chat: `/status`, `/print`, `/photo`, `/pause`, `/resume`, `/cancel`, `/belt`, and buttons under alerts. `off` keeps alerts only. |
| `NTFY_TOPIC` (secret) | Optional. An [ntfy](https://ntfy.sh) topic for the same alerts. Note: ntfy.sh limits anonymous senders per IP address, and Workers share IP addresses, so alerts often hit ntfy.sh's daily quota; use Telegram, a paid ntfy plan, or your own ntfy server (`NTFY_URL`). |
| `CONTROLLER_URL` | Optional. Where tapping an alert takes you (this controller's URL). |
| `DETECT_EVERY_MIN` | Optional. Minutes between spaghetti-watch camera checks (default 5). |
| `SNAPSHOT_PATH` | Optional. Camera snapshot path on the printer (default `/webcam/?action=snapshot`). |

Leave `TEAM_DOMAIN` and `POLICY_AUD` empty for now. Until they're set, the Worker shows a setup page and never contacts your printer.

### 3. Put Cloudflare Access in front of the Worker

1. **Workers & Pages → klipper-remote → Settings → Domains & Routes**, and turn on **Cloudflare Access** for the `workers.dev` route.
2. The dialog shows your **team domain** and **AUD tag**. Under **Settings → Variables and Secrets**, set `TEAM_DOMAIN` (e.g. `https://yourteam.cloudflareaccess.com`) and `POLICY_AUD` to those values.
3. In **Zero Trust → Access → Applications**, edit the new Worker application's policy so only your email is allowed.

Open the Worker's URL, sign in, and the controller connects.

## Try it without a printer

Open `public/index.html#demo` in a browser for a simulated printer mid-print, or `#demo-belt` for a belt printer.

## Limits

- Cloudflare limits a single request to **100 MB** on the free and Pro plans, for the Worker and for your printer hostname alike. With the klipper-tunnel upload receiver installed (the default), the page compresses G-code in your browser and sends it in 16 MB chunks, so files of any size work, and `.zip` / `.gcode.gz` uploads are accepted too. Without the receiver, uploads are limited to about 95 MB and the page says so up front.
- One printer per deployment. Deploy again under another name for a second printer.

## Development

```bash
npm install
npm test        # Access JWT checks, endpoint allowlist, temperature limits
npx wrangler dev
```


## Alerts and the spaghetti watch

These run from a cron trigger on the Worker, so nothing extra is installed on the printer.

1. Create the state store: `npx wrangler kv namespace create klipper-remote-state`, and put its id in the `kv_namespaces` entry in `wrangler.jsonc`.
2. Alerts: create a bot with @BotFather in Telegram (or reuse one), then run `scripts/telegram-setup.sh`. It asks for the token without echoing it, finds your chat id when you send the bot /start (or asks for it if the bot already uses a webhook), stores both as Worker secrets and deploys.
3. Deploy. Open the controller, **Send a test alert**, then tick the license box and **Watch my prints**.

The watch costs a few thousand Workers AI neurons a day while printing at the default 5-minute interval (images count as roughly 1,600–6,400 tokens each). It only judges what the camera can see: a camera aimed at the nozzle works far better than a wide shot of the room. Spaghetti alerts include the snapshot, so it passes through Telegram (or ntfy).

### Belt printers and the queue

Moonraker starts the next queued job right after the last one ends. On a belt printer, set `job_transition_gcode` in the `[job_queue]` section of `moonraker.conf` to a macro that rolls the belt (IdeaFormer: `DEMOLDING`), or each part starts right behind the previous one.

## Public live view (optional)

Show the printer's cameras to anyone, for example embedded on your website, without exposing the printer.

The live view is a **separate Worker** (`live/`) on its own public hostname. It can't control the printer:

- **Code:** it only ever fetches three fixed addresses: `/webcam/?action=snapshot` and `/webcam2/?action=snapshot` on `PRINTER_URL`, and `/api/frame.jpeg?src=bambu` on `BAMBU_URL` (camera 3, a separate camera bridge). Visitors' paths and query strings are never passed on, it has no Moonraker calls, and it answers only `GET /1`, `/2`, `/3` (MJPEG) and `/1.jpg`, `/2.jpg`, `/3.jpg`.
- **Credentials:** it uses its own Access service token, which Access allows on the printer's `/webcam` paths and on the camera bridge's snapshot path **only**. Even a bug in the Worker can't reach the printer's API with that token.
- **Switch:** it's off until you turn it on in the controller (Camera → Public live view), optionally only while printing. "Only while printing" follows the Klipper printer, so it also turns off camera 3 when Klipper isn't printing. When it's off, visitors get an "off air" picture and the printer isn't contacted.
- **Printer load:** frames are cached at the edge, so the printer sees at most `LIVE_FPS` requests a second per camera per Cloudflare location, however many people watch.

Setup:

1. **Service token.** Zero Trust → Access → Service credentials → create a token, e.g. `printer-live (cameras only)`.
2. **Camera-only Access app.** Add a self-hosted Access application for your printer hostname with the paths `webcam` and `webcam2`. Give it three policies:
   - **Allow:** your email (keeps Fluidd's camera working for you).
   - **Service Auth:** the controller's token.
   - **Service Auth:** the new live token.

   Don't add the live token anywhere else. A path app is more specific than the hostname app, so it wins for those paths only.
3. **Camera 3 (optional, separate host).** Camera 3 is served by a camera bridge on its own hostname, e.g. `printer-bambu.example.com`. Add a second self-hosted Access application for that hostname with one policy, **Service Auth**, for the same live token. Don't give it any other policy.
4. **Configure the Worker.** In `live/wrangler.jsonc`, set:
   - the public route, e.g. `printer-live.example.com` (not behind Access);
   - the same KV namespace as the controller;
   - `PRINTER_URL`;
   - `BAMBU_URL`, the camera bridge's origin, e.g. `https://printer-bambu.example.com` (just the hostname, no path; it isn't a secret). The setup script needs it.

   Then set `LIVE_URL` in the controller's `wrangler.jsonc` to the same address and redeploy the controller.
5. **Run the setup script:** `bash scripts/live-setup.sh`. It asks for the token without showing it, then checks the token can fetch both printer camera snapshots and the camera 3 snapshot, and is **refused** on `/server/info`, `/printer/info`, `/server/files/list`, `/machine/system_info` and `/` on the printer, and on `/`, `/api`, `/api/config`, `/api/streams` on the camera bridge. It stops if any of them get through. Only then does it deploy and store the secrets.
6. **Embed it** in your site:

   ```html
   <img src="https://printer-live.example.com/1" alt="Printer camera">
   ```

   An MJPEG stream ends after 10 minutes. For an always-on page, refresh `/1.jpg` every second instead.

## Telegram commands

With `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` and the KV binding set, you can run the printer from your Telegram chat with the bot:

- `/status`: progress, temperatures and a camera photo, with buttons for what makes sense now.
- `/print`: your newest G-code files as buttons. Pick one to see what it was sliced for against the loaded filament, then confirm to start.
- `/photo`: a photo from each camera.
- `/pause`, `/resume`: pause or resume the print.
- `/cancel`: cancel the print (asks first).
- `/belt`: roll the belt (asks first).

Alerts get matching buttons too, such as Resume and Cancel under a "paused" alert.

How it stays safe:

- **No public endpoint.** There's no webhook. The Worker's once-a-minute cron asks Telegram for new messages, holding a long poll of about 50 seconds, so nothing on the internet can send requests to it.
- **Only your chat.** It answers only the private chat whose id is `TELEGRAM_CHAT_ID`. Other people and group chats are ignored.
- **One-time buttons.** Buttons carry a random code that works once and expires after 10 minutes, never a command or file name.
- **Confirmation.** Starting a print, cancelling and rolling the belt need a second tap.
- **Live checks.** Every action re-checks the printer first: nothing starts while a print is running, and Klipper must be ready.

Anyone who can use your Telegram account can use these commands, so keep two-step verification on in Telegram. Set `TELEGRAM_COMMANDS` to `off` to keep alerts but turn commands off.
