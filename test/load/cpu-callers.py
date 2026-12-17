"""Busy time in a V8 .cpuprofile, charged to the nearest src/modules function on each sample's stack (the service code
that built the query or ran the computation), so library time shows up under the code that asked for it.
  python3 test/load/cpu-callers.py <file.cpuprofile> [n]"""
import collections
import json
import sys

p = json.load(open(sys.argv[1]))
nodes = {n['id']: n for n in p['nodes']}
parent = {c: n['id'] for n in p['nodes'] for c in n.get('children', [])}
dt = collections.Counter()
for sid, d in zip(p['samples'], p['timeDeltas']):
    dt[sid] += d
by = collections.Counter()
busy = 0
for nid, t in dt.items():
    f = nodes[nid]['callFrame']
    if f['functionName'] == '(idle)':
        continue
    busy += t
    who = '(no src/modules frame: framework, driver callbacks, GC)'
    n = nid
    while n is not None:
        cf = nodes[n]['callFrame']
        if '/src/modules/' in cf['url']:
            who = f"{cf['url'].split('/src/modules/')[1]}:{cf['functionName'] or '(anon)'}"
            break
        n = parent.get(n)
    by[who] += t
print(f'{busy / 1e6:.1f} s busy')
for k, v in by.most_common(int(sys.argv[2]) if len(sys.argv) > 2 else 20):
    print(f'{v / 1000:8.0f} ms {v / busy * 100:5.1f}%  {k}')
