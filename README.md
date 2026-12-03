# Klipper Cloudflare Tunnel

Reach your Klipper printer from anywhere: open Mainsail or Fluidd, watch the camera and start prints, without opening ports, setting up a VPN or paying for a relay. It runs on Cloudflare's free tier.

The project has two parts. Use the first on its own or add the second:

| Part | What it does | Where it runs |
|---|---|---|
| **`klipper-tunnel`** installer | Connects your printer to Cloudflare through an outbound-only tunnel and puts a Cloudflare Access login in front of it | The printer's Linux host (Raspberry Pi, the printer's built-in board, etc.) |
| **Klipper Remote** web controller | A simple control page (status, camera, upload, start, pause, cancel, temperatures) you deploy to your own Cloudflare account with one button | Cloudflare Workers |

## Safe by default

A printer is a heater attached to motors, so this project is cautious:

- **It never reads or changes `printer.cfg`**, and never restarts Klipper.
- **It refuses to install or uninstall while a print is running.** Package installs can starve Klipper of CPU and cause timing errors.
- **The tunnel runs at low CPU and disk priority** so it can't compete with Klipper.
- **It won't leave your printer open.** After setup it checks your hostname from the outside. If the printer answers without a login, it stops the tunnel and tells you how to fix it.
- **Every Moonraker change can be undone exactly.** It adds one line to `moonraker.conf` and one to `moonraker.asvc`, saves a backup first, and `uninstall` restores both files byte for byte.
- **The web controller fails closed.** It does nothing until Cloudflare Access is configured, checks the Access login signature on every request, only forwards the specific Moonraker calls its page uses, and enforces heater temperature limits on Cloudflare's side.

## What you need

- A Klipper printer running **Moonraker** with Mainsail or Fluidd (MainsailOS, FluiddPi, KIAUH installs, and most vendor Klipper boards you can SSH into)
- A domain on a **free Cloudflare account**
- SSH access to the printer's host

## Part 1: the tunnel

On the printer's host, logged in as your normal user (not root):

```bash
git clone https://github.com/johnpg82/klipper-cloudflare-tunnel.git
cd klipper-cloudflare-tunnel
./klipper-tunnel install
```

The installer asks for a hostname (for example `printer.example.com`) and lets you choose how to create the tunnel:

1. **Dashboard token** (easiest). In the Cloudflare dashboard go to **Zero Trust → Networks → Tunnels → Create a tunnel**, choose *Cloudflared*, and add a public hostname pointing to `http://localhost:80`. Then paste the install command it shows; the installer pulls the token out of it.
2. **Sign in here.** The installer prints a login link. Open it on your phone or laptop, pick your domain, and the installer creates the tunnel and DNS record for you.

### Lock it with Cloudflare Access (required)

Tunnel traffic reaches Moonraker from `localhost`, and most Klipper setups trust localhost completely. **Cloudflare Access is the lock on your printer.** In the dashboard:

1. **Zero Trust → Access → Applications → Add an application → Self-hosted**
2. Application domain: your printer hostname
3. Add a policy: **Allow**, include **Emails** = your email (add a security key requirement if you like; see [docs/security.md](docs/security.md))
4. Save, then run:

```bash
./klipper-tunnel check
```

You should see `Protected`. Open your hostname in a browser, sign in, and Mainsail or Fluidd loads.

### Commands

| Command | What it does |
|---|---|
| `./klipper-tunnel install` | Set up (asks for what it needs) |
| `./klipper-tunnel check` | Confirm a login is required; stops the tunnel if not |
| `./klipper-tunnel status` | Tunnel and printer state |
| `./klipper-tunnel stop` / `start` | Turn remote access off or on. Also available in Mainsail/Fluidd's service menu as `klipper-tunnel` |
| `./klipper-tunnel uninstall` | Remove everything and restore Moonraker's files |
| `./klipper-tunnel enable-uploads` / `disable-uploads` | Add or remove the large-upload receiver (installed by default) |

Add `--dry-run` to any command to see what it would do without changing anything. Run `./klipper-tunnel --help` for all options, including non-interactive flags for scripted installs.

## Part 2: the web controller (optional)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/johnpg82/klipper-cloudflare-tunnel/tree/main/web)

A focused control page you can use from your phone, deployed to your own Cloudflare account. It talks to your printer through the tunnel from Part 1. To try the page with a simulated printer first, open `web/public/index.html#demo` (or `#demo-belt` for belt printers) in a browser.

Setup takes about five minutes. See [web/README.md](web/README.md).

### Large G-code files

Cloudflare limits a single upload to 100 MB on its free and Pro plans, and long prints (belt printers especially) often produce bigger files. The installer adds a small **upload receiver** so the web controller can send files of any size:

- Your browser compresses the G-code as it reads it (G-code shrinks 5 to 7 times; a 349 MB file goes over the wire as about 58 MB) and sends it in checksummed 16 MB chunks.
- The receiver on the printer rebuilds the file, unpacks it, verifies it, and only then moves it into your gcodes folder. Moonraker picks it up like any other upload.
- Dropped connections are retried, and if you close the page you can upload the same file again: chunks that already arrived are skipped.
- A `.zip` with one G-code file inside (for example from Finder's **Compress**) also works, and so does `.gcode.gz`.

The receiver listens on `127.0.0.1` only, is reached through the same tunnel and Access login, runs at idle disk priority, can write only to the gcodes folder and its own staging folder, never overwrites the file that's printing, and uses only Python's standard library.

**Dashboard-token tunnels need one extra route.** In **Networking → Tunnels → your tunnel → Routes**, add a published application route for the same hostname with path `^/klipper-tunnel/upload` and service `http://localhost:7131`, above the existing route for that hostname. (Sign-in-here installs add it automatically.)

Already installed? Run `./klipper-tunnel enable-uploads` once the printer is idle.

## Sending prints from OrcaSlicer away from home

See [docs/orcaslicer.md](docs/orcaslicer.md). In short, `cloudflared access tcp` on your computer makes the printer appear at `localhost`, after the same Access login.

## How it works

```
 Your phone/laptop ──HTTPS──▶ Cloudflare Access (login) ──▶ Tunnel ──▶ cloudflared on the printer host ──▶ Mainsail/Fluidd + Moonraker
 Klipper Remote page ──▶ Worker (checks login, allowlist, limits) ──service token──▶ same tunnel
```

The printer only makes outbound connections. Nothing on your network is opened to the internet.

## Development

```bash
python3 -m pytest tests          # moonraker.conf editing
bash tests/test_cli.sh           # installer safety paths (fake curl/sudo/systemctl)
shellcheck klipper-tunnel
cd web && npm install && npm test  # Worker: Access checks, allowlist, temperature limits
```

## License

MIT. See [LICENSE](LICENSE).
