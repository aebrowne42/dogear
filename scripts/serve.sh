#!/bin/sh
# Start the server as a service (systemd runs this at boot; see "Run it as a service" in the README).
# Installs the packages first when package-lock.json changed since the last install (a pull, a merge, a new dependency),
# then replaces itself with the server, so systemd sees node's exit code. PORT, DATA_DIR etc. come from the service.
set -u
cd "$(dirname "$0")/.."
stamp=node_modules/.installed-lock-sha256
want=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ ! -d node_modules ] || [ "$(cat "$stamp" 2>/dev/null)" != "$want" ]; then
  echo "package-lock.json changed: installing packages"
  if npm ci --no-audit --no-fund; then echo "$want" > "$stamp"
  else echo "npm ci failed; starting with the packages already installed" >&2
  fi
fi
exec node server.js
