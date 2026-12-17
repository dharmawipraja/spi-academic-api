# Self time by function in a V8 .cpuprofile:  python3 test/perf/cpu-top.py <file> [n]
import json, sys, collections
p = json.load(open(sys.argv[1]))
nodes = {n['id']: n for n in p['nodes']}
dt = collections.Counter()
for sid, d in zip(p['samples'], p['timeDeltas']): dt[sid] += d
self_ = collections.Counter()
for nid, t in dt.items():
    f = nodes[nid]['callFrame']
    self_[f"{f['functionName'] or '(anon)'}  {f['url'].split('/academic-api/')[-1].split('/node_modules/')[-1]}:{f['lineNumber'] + 1}"] += t
total = sum(self_.values())
for k, v in self_.most_common(int(sys.argv[2]) if len(sys.argv) > 2 else 15): print(f"{v / 1000:9.1f} ms {v / total * 100:5.1f}%  {k}")
