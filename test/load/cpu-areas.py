"""Self time in a V8 .cpuprofile, by area: each library under node_modules, each src/ folder, Node's own internals, the
garbage collector and idle time. For a profile of the API under load (run.ts API_NODE_OPTIONS=--cpu-prof ...).
  python3 test/load/cpu-areas.py <file.cpuprofile> [n]"""
import collections
import json
import re
import sys

p = json.load(open(sys.argv[1]))
nodes = {n['id']: n for n in p['nodes']}
dt = collections.Counter()
for sid, d in zip(p['samples'], p['timeDeltas']):
    dt[sid] += d


def area(f):
    url, name = f['url'], f['functionName']
    if not url:
        return name if name.startswith('(') else '(native or builtin)'
    m = re.search(r'node_modules/(?:\.pnpm/[^/]+/node_modules/)?(@[^/]+/[^/]+|[^/]+)', url)
    if m:
        return m.group(1)
    if url.startswith('node:'):
        return 'node:' + url[5:].split('/')[0]
    m = re.search(r'/academic-api/(src/(?:modules/)?[^/]+)', url)
    return m.group(1) if m else url


by = collections.Counter()
for nid, t in dt.items():
    by[area(nodes[nid]['callFrame'])] += t
total = sum(by.values())
busy = total - by.get('(idle)', 0)
print(f'{total / 1e6:.1f} s sampled, {busy / 1e6:.1f} s not idle')
for k, v in by.most_common(int(sys.argv[2]) if len(sys.argv) > 2 else 25):
    print(f'{v / 1000:9.0f} ms {v / busy * 100:5.1f}% of busy  {k}')
