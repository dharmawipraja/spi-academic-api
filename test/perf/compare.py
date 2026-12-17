# Compares two bench runs: python3 test/perf/compare.py before-1 after [before-2]
# With a second baseline, a route whose change is within the two baselines' spread (or 10%) is marked as noise.
import json, sys
D = 'docs/superpowers/2026-12-17-endpoints/'
def load(label):
    out = {}
    for suffix in ('', '-writes'):
        try:
            for r in json.load(open(f'{D}{label}{suffix}.json')): out[r['name']] = r
        except FileNotFoundError: pass
    return out
a, b = load(sys.argv[1]), load(sys.argv[2])
c = load(sys.argv[3]) if len(sys.argv) > 3 else {}
rows = sorted(a, key=lambda n: -a[n]['medianMs'])
print(f"{'route':48} {'before':>9} {'after':>9} {'change':>8} {'q before':>8} {'q after':>8}")
for n in rows:
    x, y = a[n], b.get(n)
    if not y: continue
    spread = abs(x['medianMs'] - c[n]['medianMs']) if n in c else 0
    delta = y['medianMs'] - x['medianMs']
    noise = abs(delta) <= max(spread, 0.10 * x['medianMs'])
    print(f"{n[:48]:48} {x['medianMs']:9} {y['medianMs']:9} {('~' if noise else '') + format(delta / x['medianMs'] * 100, '+.0f') + '%':>8} {x['queries']:8} {y['queries']:8}")
