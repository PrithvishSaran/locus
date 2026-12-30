#!/bin/sh
# Start the model server first; Locus waits for it and connects on its own.
cd "$(dirname "$0")" || exit 1
: "${LOCUS_PORT:=7420}"
export LOCUS_PORT NODE_OPTIONS="--disable-warning=ExperimentalWarning"
[ -d node_modules ] || npm ci || exit 1
node scripts/fresh.mjs || npm run build || exit 1
echo "Locus: http://127.0.0.1:$LOCUS_PORT"
exec node dist/server/main.mjs
