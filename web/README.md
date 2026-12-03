# Klipper Remote: web controller

A small control page for one Klipper printer, served by a Cloudflare Worker in your own account. It shows status, temperatures and the camera, and lets you upload, start, pause, cancel and emergency-stop prints.

It relays requests to your printer through the tunnel set up by `klipper-tunnel` (Part 1 of this repo). Set that up first.

## What it will and won't do

The Worker refuses everything except the specific Moonraker calls the page uses:

- **Read:** print status, temperatures, the G-code file list and file details, webcam info and stream
- **Print control:** upload G-code, start, pause, resume, cancel, emergency stop, firmware restart
- **Delete:** G-code files only
- **Heaters:** set nozzle and bed targets, capped at `MAX_NOZZLE_TEMP` / `MAX_BED_TEMP`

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

Leave `TEAM_DOMAIN` and `POLICY_AUD` empty for now. Until they're set, the Worker shows a setup page and never contacts your printer.

### 3. Put Cloudflare Access in front of the Worker

1. **Workers & Pages → klipper-remote → Settings → Domains & Routes**, and turn on **Cloudflare Access** for the `workers.dev` route.
2. The dialog shows your **team domain** and **AUD tag**. Under **Settings → Variables and Secrets**, set `TEAM_DOMAIN` (e.g. `https://yourteam.cloudflareaccess.com`) and `POLICY_AUD` to those values.
3. In **Zero Trust → Access → Applications**, edit the new Worker application's policy so only your email is allowed.

Open the Worker's URL, sign in, and the controller connects.

## Try it without a printer

Open `public/index.html#demo` in a browser for a simulated printer mid-print, or `#demo-belt` for a belt printer.

## Limits

- Uploads go through the Worker, so a single G-code file can be at most **100 MB** on the free plan. Larger files can be uploaded through Mainsail/Fluidd at your printer hostname.
- One printer per deployment. Deploy again under another name for a second printer.

## Development

```bash
npm install
npm test        # Access JWT checks, endpoint allowlist, temperature limits
npx wrangler dev
```
