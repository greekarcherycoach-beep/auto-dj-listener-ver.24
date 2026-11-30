#!/bin/sh
cd "$(dirname "$0")" || exit 1
CADDY_PID=
# Caddy (HTTPS στη θύρα 443): ξεκινά μόνο αν υπάρχει Caddyfile και είναι εγκατεστημένο
if [ -f Caddyfile ]; then
  if command -v caddy >/dev/null 2>&1; then
    if pgrep -x caddy >/dev/null 2>&1; then
      echo "Το Caddy τρέχει ήδη, δεν ξεκινά δεύτερο."
    else
      echo "Εκκίνηση Caddy..."
      caddy run --config Caddyfile &
      CADDY_PID=$!
      sleep 2
    fi
  else
    echo "ΠΡΟΣΟΧΗ: Υπάρχει Caddyfile αλλά το Caddy δεν είναι εγκατεστημένο."
  fi
fi
trap '[ -n "$CADDY_PID" ] && kill "$CADDY_PID" 2>/dev/null' EXIT INT TERM
# Άνοιγμα της σελίδας διαχείρισης (αν υπάρχει περιβάλλον γραφικών)
PORT=$(node src/adminport.js)
( sleep 4; (xdg-open "http://localhost:$PORT" || open "http://localhost:$PORT") >/dev/null 2>&1 ) &
node src/server.js
