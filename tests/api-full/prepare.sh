#!/usr/bin/env bash
# Makes throw-away copies of the two databases and a separate build for the test server.
# Run from Git Bash in this folder. The real databases and dist/ are only read.
set -e
cd "$(dirname "$0")/../.."
export PGPASSWORD=$(grep -E "^DB_PASSWORD=" .env | cut -d= -f2- | tr -d '\r')
PG="/c/Program Files/PostgreSQL/18/bin"; TMP=$(mktemp -d)
for pair in "EMP_Espat_Society:EMP_APITest_1225" "EMP_Analytics_DB:EMP_APITest_1225_Analytics"; do
  "$PG/pg_dump.exe" -h localhost -U postgres -Fc -f "$TMP/${pair##*:}.dump" "${pair%%:*}"
  "$PG/createdb.exe" -h localhost -U postgres "${pair##*:}"
  "$PG/pg_restore.exe" -h localhost -U postgres -d "${pair##*:}" -j 4 "$TMP/${pair##*:}.dump"
done
rm -rf "$TMP"
npx tsc -p tsconfig.build.json --outDir dist-apitest --incremental false
sed -i "s/database: 'EMP_Analytics_DB'/database: 'EMP_APITest_1225_Analytics'/" dist-apitest/app.module.js
sed -i "s/app.listen(port, '0.0.0.0')/app.listen(port, '127.0.0.1')/" dist-apitest/main.js
echo "Ready. Start the server:  node tests/api-full/start-test-server.js"
