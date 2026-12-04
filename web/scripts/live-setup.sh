#!/usr/bin/env bash
# Set up the public live view Worker: store its camera-only service token,
# prove the token can reach the cameras and NOTHING else, then deploy.
#
# Run from the folder that holds the controller's wrangler.jsonc:
#   bash scripts/live-setup.sh            (repo)   or   bash live-setup.sh (deploy folder)
set -euo pipefail

cd "$(dirname "$0")"
[ -f live/wrangler.jsonc ] || cd ..
[ -f live/wrangler.jsonc ] || { echo "Can't find live/wrangler.jsonc next to this script." >&2; exit 1; }

PRINTER_URL=$(sed -n 's/.*"PRINTER_URL": *"\(https:[^"]*\)".*/\1/p' live/wrangler.jsonc | head -1)
[ -n "$PRINTER_URL" ] || { echo "Set PRINTER_URL in live/wrangler.jsonc first." >&2; exit 1; }

echo "Service token for the live view (Zero Trust > Access > Service credentials)."
echo "Typing is hidden. Nothing is printed or saved except into Cloudflare's secret store."
read -r -s -p "Client ID: " CID; echo
read -r -s -p "Client Secret: " CSEC; echo
# Accept the value alone or the whole "CF-Access-Client-Id: ..." line the dashboard's copy button gives.
clean() {  # trims spaces/quotes and a pasted "CF-Access-Client-Id:" header name; plain bash, works on macOS
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
  shopt -s nocasematch
  if [[ "$v" =~ ^CF-Access-Client-(Id|Secret)[[:space:]]*:[[:space:]]*(.*)$ ]]; then v="${BASH_REMATCH[2]}"; fi
  shopt -u nocasematch
  v="${v#[\"\']}"; v="${v%[\"\']}"
  printf '%s' "$v"
}
CID=$(clean "$CID"); CSEC=$(clean "$CSEC")
case "$CSEC" in *.access) T="$CID"; CID="$CSEC"; CSEC="$T"; echo "(Those were the wrong way round; swapped them.)";; esac
[[ "$CID" =~ ^[0-9a-f]{32}\.access$ ]] || { echo "That Client ID doesn't look right: it should be 32 letters/digits ending in .access." >&2; exit 1; }
[[ "$CSEC" =~ ^[0-9a-f]{64}$ ]] || { echo "That Client Secret doesn't look right: it should be 64 letters/digits." >&2; exit 1; }

probe() {  # prints the HTTP status and content type for one path, using the token from stdin
  curl -s -o /dev/null -w '%{http_code} %{content_type}' --max-time 15 -K - "$PRINTER_URL$1" <<EOF
header = "CF-Access-Client-Id: $CID"
header = "CF-Access-Client-Secret: $CSEC"
EOF
}

echo
echo "Checking what this token can reach on $PRINTER_URL ..."
fail=0
for p in '/webcam/?action=snapshot' '/webcam2/?action=snapshot'; do
  r=$(probe "$p"); case "$r" in "200 image/jpeg"*) echo "  ok      $p  (camera)";; *) echo "  PROBLEM $p  -> $r (should be a camera image)"; fail=1;; esac
done
for p in '/server/info' '/printer/info' '/printer/objects/query?print_stats' '/server/files/list' '/machine/system_info' '/' '/api/version'; do
  r=$(probe "$p"); case "$r" in 200*) echo "  DANGER  $p  -> $r  (the token can reach the printer!)"; fail=2;; *) echo "  blocked $p  -> ${r%% *}";; esac
done
if [ "$fail" = 2 ]; then
  echo; echo "Stopping: this token can reach more than the cameras. Fix the Access policies (see README) and run this again." >&2; exit 2
fi
[ "$fail" = 1 ] && echo && echo "Note: a camera didn't answer. Carrying on; check the Access app for the /webcam paths." >&2

echo
echo "Deploying the live view (it shows 'off air' until it has its token and you switch it on)..."
npx wrangler deploy --config live/wrangler.jsonc
echo "Saving the token as Worker secrets..."
printf '%s' "$CID"  | npx wrangler secret put LIVE_CLIENT_ID --config live/wrangler.jsonc >/dev/null
printf '%s' "$CSEC" | npx wrangler secret put LIVE_CLIENT_SECRET --config live/wrangler.jsonc >/dev/null
unset CID CSEC
echo
echo "Done. Turn it on from the controller: Camera > Public live view > Show publicly."
