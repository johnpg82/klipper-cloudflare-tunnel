#!/usr/bin/env bash
# Connect Klipper Remote alerts to your own Telegram bot.
#  1. In Telegram, message @BotFather, send /newbot, and copy the token it gives you.
#  2. Run this from the folder with wrangler.jsonc. It asks for the token (hidden),
#     waits for you to send /start to your bot, then stores the token and your
#     chat id as Worker secrets and redeploys.
set -euo pipefail
cd "$(dirname "$0")"
[[ -f wrangler.jsonc ]] || cd ..
[[ -f wrangler.jsonc ]] || { echo "Run this from the folder that has wrangler.jsonc"; exit 1; }

read -rsp "Bot token from @BotFather (hidden): " TOKEN; echo
[[ $TOKEN =~ ^[0-9]{5,}:[A-Za-z0-9_-]{30,}$ ]] || { echo "That doesn't look like a bot token."; exit 1; }
tg() { curl -fsS --max-time 20 "https://api.telegram.org/bot${TOKEN}/$1" "${@:2}"; }

bot=$(tg getMe | python3 -c 'import sys,json; print(json.load(sys.stdin)["result"]["username"])') \
  || { echo "Telegram didn't accept that token."; exit 1; }
echo "Bot: @${bot}"

chat=""
hook=$(tg getWebhookInfo | python3 -c 'import sys,json; print(json.load(sys.stdin)["result"].get("url",""))' || true)
if [[ -n $hook ]]; then
  # The bot already delivers messages to a webhook (it's used elsewhere), so
  # its messages can't be read here. Leave that webhook alone and ask instead.
  echo "This bot already has a webhook, so I won't read its messages."
  echo "Your chat id: message @userinfobot in Telegram and it replies with your id."
  read -rp "Your Telegram chat id: " chat
  [[ $chat =~ ^-?[0-9]{4,}$ ]] || { echo "That doesn't look like a chat id."; exit 1; }
else
  echo "Now open Telegram, find @${bot}, and send it /start. Waiting up to 2 minutes..."
fi

for _ in $(seq 1 24); do
  [[ -n $chat ]] && break
  chat=$(tg "getUpdates?timeout=5&allowed_updates=%5B%22message%22%5D" | python3 -c '
import sys, json
ids = [u["message"]["chat"]["id"] for u in json.load(sys.stdin).get("result", [])
       if "message" in u and u["message"]["chat"].get("type") == "private"]
print(ids[-1] if ids else "")') || chat=""
  [[ -n $chat ]] && break
done
[[ -n $chat ]] || { echo "No message seen. Send /start to @${bot}, then run this again."; exit 1; }
echo " ok Found your chat"

printf '%s' "$TOKEN" | npx wrangler secret put TELEGRAM_BOT_TOKEN
printf '%s' "$chat" | npx wrangler secret put TELEGRAM_CHAT_ID

if npx wrangler secret list 2>/dev/null | grep -q '"NTFY_TOPIC"'; then
  read -rp "Also stop the ntfy alerts? [Y/n] " a
  if [[ ${a:-Y} =~ ^[Yy] ]]; then echo y | npx wrangler secret delete NTFY_TOPIC >/dev/null && echo " ok ntfy alerts removed"; fi
fi

npx wrangler deploy
tg sendMessage -d chat_id="$chat" --data-urlencode "text=Klipper Remote is connected. Printer alerts will arrive here." >/dev/null
echo
echo "Done. You should have a message from @${bot}. On the controller, try 'Send a test alert'."
