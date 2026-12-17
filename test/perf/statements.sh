#!/bin/sh
# The slowest statements of one route on academic_perf (after a bench run there made its accounts), from Postgres' log:
#   PERF_AS=perf-pimpinan@perf.local sh test/perf/statements.sh /api/overview [count]
set -e
docker exec academic-api-postgres-1 psql -U academic -d postgres -qc "alter database academic_perf set log_min_duration_statement = 0"
node test/perf/one.ts "$1" 3 > /dev/null
docker exec academic-api-postgres-1 psql -U academic -d postgres -qc "alter database academic_perf reset log_min_duration_statement"
docker logs --since 2m academic-api-postgres-1 2>&1 | awk '/perf-mark 2/{f=1} f' | grep -o "duration: [0-9.]* ms  [a-z]* [^:]*: .*" | sort -t' ' -k2 -rn | head -"${2:-8}" | cut -c1-240
