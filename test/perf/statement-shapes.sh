#!/bin/sh
# Postgres time by statement shape for one call of a route (any method) on academic_perf:
#   sh test/perf/statement-shapes.sh POST /api/magang/luluskan body.json
set -e
docker exec academic-api-postgres-1 psql -U academic -d postgres -qc "alter database academic_perf set log_min_duration_statement = 0"
node test/perf/one.ts "$2" 1 "$1" "$3" > /dev/null
docker exec academic-api-postgres-1 psql -U academic -d postgres -qc "alter database academic_perf reset log_min_duration_statement"
docker logs --since 2m academic-api-postgres-1 2>&1 | awk '/perf-mark 0/{f=1} f' | grep -o "duration: [0-9.]* ms  [a-z]* [^:]*: .*" | python3 -c "
import sys, collections, re
t = collections.Counter(); n = collections.Counter()
for line in sys.stdin:
    m = re.match(r'duration: ([0-9.]+) ms  (\w+) [^:]*: (.*)', line)
    key = re.sub(r'\\\$\d+', '?', m.group(3))[:150]
    t[key] += float(m.group(1)); n[key] += 1
print(f'total {sum(t.values()):.0f} ms over {sum(n.values())} steps')
for k, v in t.most_common(8): print(f'{v:8.1f} ms {n[k]:5}x  {k}')
"
