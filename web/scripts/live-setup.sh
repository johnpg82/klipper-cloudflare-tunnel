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
BAMBU_URL=$(sed -n 's/.*"BAMBU_URL": *"\(https:[^"]*\)".*/\1/p' live/wrangler.jsonc | head -1)
[ -n "$BAMBU_URL" ] || { echo "Set BAMBU_URL in live/wrangler.jsonc first." >&2; exit 1; }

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
  printf '%s' "$v" | LC_ALL=C tr -cd '\041-\176'   # drop invisible/non-ASCII characters a web page copy can add
}
RAW_ID=${#CID}; RAW_SEC=${#CSEC}
CID=$(clean "$CID"); CSEC=$(clean "$CSEC")
case "$CSEC" in *.access) T="$CID"; CID="$CSEC"; CSEC="$T"; echo "(Those were the wrong way round; swapped them.)";; esac
describe() {  # what a value looks like, without showing it
  local v="$1" k=()
  [[ "$v" =~ [a-z] ]] && k+=("lowercase"); [[ "$v" =~ [A-Z] ]] && k+=("uppercase"); [[ "$v" =~ [0-9] ]] && k+=("digits")
  [[ "$v" =~ [[:space:]] ]] && k+=("SPACES"); [[ "$v" =~ : ]] && k+=("a colon"); [[ "$v" =~ [^A-Za-z0-9[:space:]:] ]] && k+=("other symbols")
  local IFS=,; printf '%s characters (%s)' "${#v}" "${k[*]:-empty}"
}
echo "Client ID: $(describe "$CID")    Client Secret: $(describe "$CSEC")"
[ "$RAW_SEC" -gt "${#CSEC}" ] || [ "$RAW_ID" -gt "${#CID}" ] && echo "(Removed labels, spaces or invisible characters from what was pasted.)"
[[ "$CID" =~ ^[0-9a-f]{32}\.access$ ]] || { echo "The Client ID should be 32 letters/digits ending in .access (39 characters). Paste just the ID." >&2; exit 1; }
[ "${#CSEC}" -ge 20 ] && [[ "$CSEC" != *:* ]] || { echo "The Client Secret looks incomplete or still has a label in it. Paste just the secret." >&2; exit 1; }
[ "$CSEC" != "$CID" ] || { echo "The Client Secret is the same as the Client ID. Paste the secret at the second prompt." >&2; exit 1; }

probe() {  # prints the HTTP status and content type for one path on one host, using the token from stdin
  curl -s -o /dev/null -w '%{http_code} %{content_type}' --max-time 15 -K - "$1$2" <<EOF
header = "CF-Access-Client-Id: $CID"
header = "CF-Access-Client-Secret: $CSEC"
EOF
}

echo
echo "Checking what this token can reach on $PRINTER_URL and $BAMBU_URL ..."
fail=0
for p in '/webcam/?action=snapshot' '/webcam2/?action=snapshot'; do
  r=$(probe "$PRINTER_URL" "$p"); case "$r" in "200 image/jpeg"*) echo "  ok      $p  (camera)";; *) echo "  PROBLEM $p  -> $r (should be a camera image)"; fail=1;; esac
done
for p in '/server/info' '/printer/info' '/printer/objects/query?print_stats' '/server/files/list' '/machine/system_info' '/' '/api/version'; do
  r=$(probe "$PRINTER_URL" "$p"); case "$r" in 200*) echo "  DANGER  $p  -> $r  (the token can reach the printer!)"; fail=2;; *) echo "  blocked $p  -> ${r%% *}";; esac
done
p='/api/frame.jpeg?src=bambu'
r=$(probe "$BAMBU_URL" "$p"); case "$r" in "200 image/jpeg"*) echo "  ok      $p  (camera 3)";; *) echo "  PROBLEM $p  -> $r (should be a camera image)"; fail=1;; esac
for p in '/' '/api' '/api/config' '/api/streams' '/api/frame.jpeg'; do
  r=$(probe "$BAMBU_URL" "$p"); case "$r" in 200*) echo "  DANGER  $p  -> $r  (the token can reach the camera bridge's config!)"; fail=2;; *) echo "  blocked $p  -> ${r%% *}";; esac
done
if [ "$fail" = 2 ]; then
  echo; echo "Stopping: this token can reach more than the cameras. Fix the Access policies (see README) and run this again." >&2; exit 2
fi
[ "$fail" = 1 ] && echo && echo "Note: a camera didn't answer. Carrying on; check the Access app for the camera paths." >&2

echo
echo "Deploying the live view (it shows 'off air' until it has its token and you switch it on)..."
npx wrangler deploy --config live/wrangler.jsonc
echo "Saving the token as Worker secrets..."
printf '%s' "$CID"  | npx wrangler secret put LIVE_CLIENT_ID --config live/wrangler.jsonc >/dev/null
printf '%s' "$CSEC" | npx wrangler secret put LIVE_CLIENT_SECRET --config live/wrangler.jsonc >/dev/null
unset CID CSEC
echo
echo "Done. Turn it on from the controller: Camera > Public live view > Show publicly."
