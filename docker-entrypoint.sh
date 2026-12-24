#!/bin/sh
set -e

PUID="${PUID:-99}"
PGID="${PGID:-100}"
DATA_DIR="${DATA_DIR:-/app/data}"
PRISMA="/opt/prisma-cli/node_modules/.bin/prisma"
SCHEMA="/app/prisma/schema.prisma"

if [ -z "$DATABASE_URL" ]; then
  echo "FATAL: DATABASE_URL is not set." >&2
  exit 1
fi

mkdir -p "$DATA_DIR"
chown -R "$PUID:$PGID" "$DATA_DIR" 2>/dev/null || true

# After a server reboot the database can come up after this container. Wait for
# it (DB_WAIT_SECONDS, default 300) instead of failing and staying stopped.
WAIT="${DB_WAIT_SECONDS:-300}"
if ! node -e '
  const u = new URL(process.env.DATABASE_URL);
  if (!u.hostname) process.exit(0); // a socket path: nothing to wait for here
  const net = require("net");
  const end = Date.now() + Number(process.argv[1]) * 1000;
  let said = false;
  const tryOnce = () => {
    const s = net.connect({ host: u.hostname, port: Number(u.port || 5432) });
    s.setTimeout(3000);
    s.once("connect", () => { s.destroy(); process.exit(0); });
    const again = () => {
      s.destroy();
      if (Date.now() > end) process.exit(1);
      if (!said) { console.log(`==> Waiting for the database at ${u.hostname}:${u.port || 5432}`); said = true; }
      setTimeout(tryOnce, 2000);
    };
    s.once("error", again);
    s.once("timeout", again);
  };
  tryOnce();
' "$WAIT"; then
  echo "FATAL: the database didn't answer within ${WAIT} seconds." >&2
  exit 1
fi

echo "==> Applying migrations"
"$PRISMA" migrate deploy --schema "$SCHEMA"

# Drift is reported, never silently corrected. Automatically reshaping a
# production schema outside the migration history hides exactly the mismatch
# that becomes expensive later.
echo "==> Checking for schema drift"
set +e
"$PRISMA" migrate diff \
  --from-url "$DATABASE_URL" \
  --to-schema-datamodel "$SCHEMA" \
  --exit-code >/dev/null 2>&1
DRIFT=$?
set -e

if [ "$DRIFT" -eq 2 ]; then
  echo "WARNING: the database does not match schema.prisma."
  echo "WARNING: starting anyway, but a migration is missing. Inspect with:"
  echo "WARNING:   prisma migrate diff --from-url \$DATABASE_URL \\"
  echo "WARNING:     --to-schema-datamodel prisma/schema.prisma --script"
else
  echo "==> Schema matches"
fi

echo "==> Starting on port ${PORT:-3000} as ${PUID}:${PGID}"
exec su-exec "$PUID:$PGID" "$@"
