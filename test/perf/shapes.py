# Postgres time by statement shape from the container's log since a marker time:  python3 test/perf/shapes.py <since> [n]
import collections, re, subprocess, sys
log = subprocess.run(['docker', 'logs', '--since', sys.argv[1], 'academic-api-postgres-1'], capture_output=True, text=True).stderr
t, n = collections.Counter(), collections.Counter()
for m in re.finditer(r'duration: ([0-9.]+) ms  (\w+) [^:]*: ([^\n]*)', log):
    key = re.sub(r'\$\d+', '?', m.group(3))[:140] or '(multi-line statement)'
    t[key] += float(m.group(1)); n[key] += 1
print(f'total {sum(t.values()):.0f} ms over {sum(n.values())} steps (parse, bind and execute each count)')
for k, v in t.most_common(int(sys.argv[2]) if len(sys.argv) > 2 else 10): print(f'{v:8.1f} ms {n[k]:5}x  {k}')
