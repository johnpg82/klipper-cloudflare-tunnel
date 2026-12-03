#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2016  # pass() always succeeds; the sed pattern is meant literally
# Exercises klipper-tunnel's safety paths with fake curl/sudo/systemctl.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/home/printer_data/config" "$T/home/printer_data/gcodes" "$T/etc" "$T/usr/local/lib"
LOG="$T/calls.log"
fails=0

# Fake curl: Moonraker answers with $FAKE_STATE; the public URL answers with
# $FAKE_PUBLIC ("access" = Access login redirect, "open" = 200, "down" = 530).
cat >"$T/bin/curl" <<'EOF'
#!/usr/bin/env bash
url="${*: -1}"
if [[ $url == *7125/printer/objects/query* ]]; then
  [[ ${FAKE_STATE:-} == unknown ]] && exit 7
  printf '{"result":{"status":{"print_stats":{"state":"%s"}}}}' "${FAKE_STATE:-standby}"; exit 0
fi
if [[ $url == http://127.0.0.1:80/ ]]; then printf 200; exit 0; fi
case ${FAKE_PUBLIC:-access} in
  access) printf '302 https://team.cloudflareaccess.com/cdn-cgi/access/login\n' ;;
  open) printf '200 \n' ;;
  down) printf '530 \n' ;;
esac
EOF
# Fake sudo: log, then run without privilege but redirect /etc paths into $T/etc.
cat >"$T/bin/sudo" <<EOF
#!/usr/bin/env bash
echo "sudo \$*" >>"$LOG"
args=(); for a in "\$@"; do a="\${a//\/etc\//$T/etc/}"; args+=("\${a//\/usr\/local\//$T/usr/local/}"); done
case \$1 in
  install) shift; a2=(); skip=0; for a in "\${args[@]:1}"; do
             if ((skip)); then skip=0; continue; fi
             case \$a in -o|-g) skip=1 ;; *) a2+=("\$a") ;; esac; done
           mkdir -p "$T/etc/systemd/system" "$T/etc/apt/sources.list.d"; exec install "\${a2[@]}" ;;
  systemctl|apt-get|tee) exit 0 ;;
  *) exec "\${args[@]}" ;;
esac
EOF
printf '#!/usr/bin/env bash\necho "systemctl $*" >>"%s"\necho active\n' "$LOG" >"$T/bin/systemctl"
printf '#!/usr/bin/env bash\necho "cloudflared 2026.11.0"\n' >"$T/bin/cloudflared"
printf '#!/usr/bin/env bash\nexit 0\n' >"$T/bin/sleep"
chmod +x "$T/bin/"*

printf '[server]\nport: 7125\n\n[authorization]\ntrusted_clients:\n    127.0.0.0/8\ncors_domains:\n    *.local\n' >"$T/home/printer_data/config/moonraker.conf"
printf 'crowsnest\n' >"$T/home/printer_data/moonraker.asvc"
cp "$T/home/printer_data/config/moonraker.conf" "$T/orig.conf"
cp "$T/home/printer_data/moonraker.asvc" "$T/orig.asvc"

kt() { env PATH="$T/bin:$PATH" HOME="$T/home" "$ROOT/klipper-tunnel" "$@"; }
pass() { printf 'PASS %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }

# Running as root is refused outside dry-run; tests run as root in CI containers,
# so run the real-install cases through a copy with the root check disabled.
sed 's/((DRY_RUN)) || \[\[ \$EUID -ne 0 \]\] ||/true ||/' "$ROOT/klipper-tunnel" >"$T/kt" && chmod +x "$T/kt"
cp -r "$ROOT/lib" "$T/lib"
ktr() { env PATH="$T/bin:$PATH" HOME="$T/home" "$T/kt" "$@"; }

# 1. Refuses to install mid-print
out=$(FAKE_STATE=printing ktr install --yes --mode token --hostname p.example.com 2>&1); rc=$?
[[ $rc -ne 0 && $out == *"printer is printing"* ]] && pass "refuses to install while printing" || fail "refuses to install while printing: $out"

# 2. Unknown state without --printer-idle in non-interactive mode stops
out=$(FAKE_STATE=unknown ktr install --yes --mode token --hostname p.example.com </dev/null 2>&1); rc=$?
[[ $rc -ne 0 && $out == *"--printer-idle"* ]] && pass "asks for --printer-idle when state unknown" || fail "unknown state: $out"

# 3. Full token install, protected by Access
out=$(TUNNEL_TOKEN="eyJhIjoiYWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkwIn0=" FAKE_PUBLIC=access ktr install --yes --mode token --hostname p.example.com 2>&1); rc=$?
[[ $rc -eq 0 && $out == *"Protected"* ]] && pass "token install ends protected" || fail "token install: $out"
grep -q "TUNNEL_TOKEN=eyJ" "$T/etc/klipper-tunnel/tunnel.env" && pass "token saved" || fail "token saved"
[[ $(stat -c %a "$T/etc/klipper-tunnel/tunnel.env") == 600 ]] && pass "token file is 600" || fail "token file mode"
grep -q "Nice=10" "$T/etc/systemd/system/klipper-tunnel.service" && pass "unit runs at low priority" || fail "unit priority"
grep -q "https://p.example.com" "$T/home/printer_data/config/moonraker.conf" && pass "cors origin added" || fail "cors origin"
grep -q "klipper-tunnel" "$T/home/printer_data/moonraker.asvc" && pass "asvc entry added" || fail "asvc"
RXU="$T/etc/systemd/system/klipper-tunnel-receiver.service"
grep -q "ReadWritePaths=$T/home/printer_data/gcodes $T/home/printer_data/.klipper-tunnel-uploads" "$RXU" && pass "receiver can only write gcodes + staging" || fail "receiver paths: $(grep ReadWrite "$RXU")"
grep -q "IOSchedulingClass=idle" "$RXU" && grep -q "ProtectSystem=strict" "$RXU" && pass "receiver is low priority and sandboxed" || fail "receiver unit"
[[ -x $T/usr/local/lib/klipper-tunnel/receiver.py ]] && pass "receiver installed outside the clone" || fail "receiver copy"
[[ $out == *"path ^/klipper-tunnel/upload"* ]] && pass "token mode explains the upload route" || fail "route help"
out2=$(FAKE_STATE=printing ktr enable-uploads 2>&1); rc=$?
[[ $rc -ne 0 && $out2 == *"printer is printing"* ]] && pass "enable-uploads refuses mid-print" || fail "enable-uploads mid-print: $out2"
[[ $out == *"Moonraker trusts localhost"* ]] && pass "warns about localhost trust" || fail "localhost warning"

# 4. Printer reachable without login -> tunnel gets stopped
: >"$LOG"
out=$(FAKE_PUBLIC=open kt check 2>&1); rc=$?
[[ $rc -eq 2 ]] && grep -q "systemctl stop klipper-tunnel" "$LOG" && pass "stops tunnel when printer is public" || fail "public printer: rc=$rc $out"

# 5. Tunnel not up yet -> no false alarm, no stop
: >"$LOG"
out=$(FAKE_PUBLIC=down kt check 2>&1); rc=$?
[[ $rc -eq 1 ]] && ! grep -q "stop" "$LOG" && pass "no false alarm while DNS propagates" || fail "down: rc=$rc"

# 6. Uninstall restores Moonraker files byte-for-byte
out=$(ktr uninstall --yes 2>&1); rc=$?
cmp -s "$T/orig.conf" "$T/home/printer_data/config/moonraker.conf" && pass "moonraker.conf restored exactly" || fail "conf restore: $(diff "$T/orig.conf" "$T/home/printer_data/config/moonraker.conf")"
cmp -s "$T/orig.asvc" "$T/home/printer_data/moonraker.asvc" && pass "moonraker.asvc restored exactly" || fail "asvc restore"
[[ ! -e $T/etc/klipper-tunnel ]] && pass "tunnel config removed" || fail "etc removed"
[[ ! -e $RXU && ! -e $T/usr/local/lib/klipper-tunnel && ! -e $T/home/printer_data/.klipper-tunnel-uploads ]] && pass "receiver removed" || fail "receiver removed"

exit $fails
