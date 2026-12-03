# Sending prints from OrcaSlicer (or another slicer) remotely

Slicers send G-code straight to Moonraker. They can't complete a Cloudflare Access browser login, so they can't connect to your printer hostname directly. `cloudflared` on your computer can do the login for them and make the printer appear at `localhost`.

## One-time setup on the printer host

Add a second hostname to the tunnel that forwards straight to Moonraker:

- **Dashboard-token tunnels:** in the tunnel's **Public hostnames**, add `printer-api.example.com` → service type **TCP**, URL `localhost:7125`.
- **Sign-in tunnels:** add these lines to `/etc/klipper-tunnel/config.yml` above the `http_status:404` line, then run `cloudflared tunnel route dns <tunnel-name> printer-api.example.com` and `sudo systemctl restart klipper-tunnel`:

```yaml
  - hostname: printer-api.example.com
    service: tcp://localhost:7125
```

Protect `printer-api.example.com` with the same Access application or policy as your main hostname.

## On your computer

Install `cloudflared` (`brew install cloudflared` on macOS, `winget install Cloudflare.cloudflared` on Windows), then run:

```bash
cloudflared access tcp --hostname printer-api.example.com --url localhost:7125
```

The first time, a browser window opens for the Access login. Leave the command running.

In OrcaSlicer, set the printer's connection to **Octo/Klipper** with host `localhost:7125`. Send prints as if the printer were on your desk.
