# Security

## Why Cloudflare Access is required

`cloudflared` runs on the printer host and forwards traffic to Mainsail/Fluidd on `localhost`. To Moonraker, every request through the tunnel looks like it comes from the machine itself, and most Klipper setups (MainsailOS, FluiddPi, KIAUH defaults) list `127.0.0.0/8` under `trusted_clients`. **Without Access, anyone who finds your hostname can move, heat and start your printer.**

That's why `klipper-tunnel check` stops the tunnel if the printer answers without a login, and why the installer warns when Moonraker trusts localhost.

## Setting up the Access application

1. **Zero Trust → Access → Applications → Add an application → Self-hosted**
2. **Application domain:** your printer hostname, e.g. `printer.example.com`
3. **Session duration:** a few hours is a good balance (24h max recommended)
4. **Policy:** Action **Allow**, include **Emails** = your address. Only add people who should be able to control the printer.
5. **Login methods:** the built-in **One-time PIN** (emailed code) works with no setup. Google, GitHub and other identity providers work too.

### Requiring a hardware security key

You can require a YubiKey or Touch ID / Face ID / Windows Hello for the printer only:

- In the application or policy settings, turn on **multi-factor authentication** and choose **Security key** (and optionally **Biometrics**).

Users then sign in as usual and tap their key before reaching the printer.

## Layers of protection

| Layer | What it stops |
|---|---|
| Outbound-only tunnel | Nothing on your network is exposed; no port forwarding |
| Cloudflare Access | Anyone without your login, before traffic reaches the printer |
| `klipper-tunnel check` | Forgetting the Access step: the tunnel is stopped |
| Web controller allowlist | Even a signed-in session can't send arbitrary G-code or touch config |
| Web controller temperature caps | Heater targets above your limits are refused before leaving Cloudflare |
| Upload receiver sandbox | Listens on 127.0.0.1 behind the same Access login; can write only the gcodes and staging folders; checks every chunk and the unpacked file; never replaces the file that's printing; stops before the disk fills |
| Moonraker API key (optional) | A second password if Access is ever misconfigured |

## Optional: require a Moonraker login too

For defense in depth, create a Moonraker user (Mainsail: *Settings → Authorization*) and set:

```ini
[authorization]
force_logins: True
```

Then Mainsail/Fluidd will ask for a password even after Access. The web controller can use a Moonraker API key (`MOONRAKER_API_KEY`) in this setup.

## Kill switch

- From anywhere: Mainsail/Fluidd's service menu lists `klipper-tunnel`. Stopping it cuts remote access, including your own current session.
- On the host: `./klipper-tunnel stop`
- In the dashboard: delete or disable the tunnel under Zero Trust → Networks → Tunnels.

## Reporting a problem

Please open a private security advisory on GitHub rather than a public issue.
