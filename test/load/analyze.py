"""Reads one load run (.tmp/load/<label>/) and writes analysis.md and analysis.json next to it: per step, what k6 asked
for and got (pages a second, page and request times, failures, dropped arrivals), the health probe, and what the API
process (probe.jsonl), its connections (pg.jsonl), the Postgres container (docker.jsonl) and its access lines (api.log)
did in the same seconds.

A step is labelled by limits set before any run (docs/superpowers/2026-12-17-load-test.md):
  degraded  p95 of any page over 1 s
  broken    1% or more of checks failed, /api/health p95 over 5 s (Docker's healthcheck timeout), more than 1% of the
            arrivals k6 could not start (no free virtual user: the server isn't keeping up), or the API process died
"""
import csv
import json
import sys
from collections import defaultdict
from pathlib import Path

d = Path(sys.argv[1])
run = json.loads((d / 'run.json').read_text())
settings = run.get('settings', {})
scenario = run['scenario']
steps = [float(x) for x in settings.get('STEPS', '1,2,4').split(',')]
step_s = float(settings.get('STEP_S', 60))


def pct(xs, q):
    if not xs:
        return None
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(q * len(xs)))]


def r1(x):
    return None if x is None else round(x, 1)


def tags_of(extra):
    return dict(kv.split('=', 1) for kv in extra.split('&') if '=' in kv) if extra else {}


page_ms = defaultdict(lambda: defaultdict(list))  # step -> (scenario, page) -> [ms]
page_bad = defaultdict(lambda: defaultdict(int))
req_ms = defaultdict(lambda: defaultdict(list))  # step -> request name -> [ms]
checks = defaultdict(lambda: [0, 0])  # step -> [failed, total], health left out
health_ms = defaultdict(list)
health_bad = defaultdict(int)
statuses = defaultdict(lambda: defaultdict(int))  # step -> "status name" -> count, non-2xx only
window = defaultdict(lambda: [1e18, 0])
dropped = []
for row in csv.DictReader(open(d / 'k6.csv')):
    m = row['metric_name']
    ts = int(row['timestamp'])
    if m == 'dropped_iterations':
        dropped.append((ts, row['scenario'], float(row['metric_value'])))
        continue
    t = tags_of(row['extra_tags'])
    step = t.get('step')
    if step is None:
        continue
    page = t.get('page', '')
    if m == 'page_ms':
        page_ms[step][(row['scenario'], page)].append(float(row['metric_value']))
        if t.get('ok') == 'false':
            page_bad[step][(row['scenario'], page)] += 1
    elif m == 'http_req_duration':
        w = window[step]
        w[0], w[1] = min(w[0], ts), max(w[1], ts)
        v = float(row['metric_value'])
        if page == 'health':
            health_ms[step].append(v)
        else:
            req_ms[step][row['name']].append(v)
        st = row['status']
        if not st.startswith('2') and not (page == 'login' and st == '401' and row['name'] == '/api/auth/me'):
            statuses[step][f"{st or 'timeout'} {row['name']}"] += 1
    elif m == 'checks':
        if page == 'health':
            if row['metric_value'].startswith('0'):
                health_bad[step] += 1
        else:
            c = checks[step]
            c[1] += 1
            if row['metric_value'].startswith('0'):
                c[0] += 1


def jsonl(name):
    p = d / name
    if not p.exists():
        return []
    return [json.loads(l) for l in p.read_text().splitlines() if l.strip()]


probe, pg, dock = jsonl('probe.jsonl'), jsonl('pg.jsonl'), jsonl('docker.jsonl')
access = []
for line in (d / 'api.log').read_text().splitlines() if (d / 'api.log').exists() else []:
    if '"msg":"request"' in line:
        a = json.loads(line)
        access.append((a['time'] / 1000, a['ms'], a['status'], a.get('route') or a['path'], a.get('queries', 0)))


def within(samples, lo, hi, key='ts', scale=1000):
    return [s for s in samples if lo * scale <= s[key] < (hi + 1) * scale]


def stat(samples, field, f):
    xs = [s[field] for s in samples if field in s]
    return r1(f(xs)) if xs else None


mean = lambda xs: sum(xs) / len(xs)
label_of = (lambda s: ['0 exporting', '1 exporting', '2 exporting', '4 exporting'][int(s)]) if scenario == 'exports' else (lambda s: f"{steps[int(s)]:g}/s")
out = []
for step in sorted(window, key=int):
    lo, hi = window[step]
    secs = max(1, hi - lo + 1)
    groups = {}
    for (scen, page), xs in page_ms[step].items():
        g = groups.setdefault(scen, {'all': [], 'pages': {}, 'bad': 0})
        g['all'] += xs
        g['pages'][page] = {'n': len(xs), 'p50': r1(pct(xs, .5)), 'p95': r1(pct(xs, .95)), 'max': r1(max(xs)), 'failed': page_bad[step][(scen, page)]}
        g['bad'] += page_bad[step][(scen, page)]
    scen_out = {s: {'pages': len(g['all']), 'perS': r1(len(g['all']) / secs), 'p50': r1(pct(g['all'], .5)), 'p95': r1(pct(g['all'], .95)), 'p99': r1(pct(g['all'], .99)),
                    'failedPages': g['bad'], 'byPage': g['pages']} for s, g in groups.items()}
    drop = sum(v for ts, sc, v in dropped if lo <= ts <= hi and sc in ('main', 'base'))
    offered = None
    if scenario in ('mix', 'page', 'login'):
        offered = steps[int(step)]
    elif scenario == 'exports':
        offered = float(settings.get('MIX_RATE', 2))
    fails, total = checks[step]
    srv = [a for a in access if lo <= a[0] < hi + 1]
    srv_ms = [a[1] for a in srv]
    slow = sorted(((n, pct(xs, .95), len(xs)) for n, xs in req_ms[step].items()), key=lambda x: -x[1])[:6]
    pr, pgs, dk = within(probe, lo, hi), within(pg, lo, hi), within(dock, lo, hi)
    worst_p95 = max((p['p95'] for g in scen_out.values() for p in g['byPage'].values() if p['n'] >= 5), default=0)
    health_p95 = pct(health_ms[step], .95) or 0
    reasons = []
    if total and fails / total >= 0.01:
        reasons.append(f'{100 * fails / total:.1f}% of checks failed')
    if health_p95 > 5000:
        reasons.append(f'health p95 {health_p95 / 1000:.1f} s')
    if offered and drop > 0.01 * offered * step_s:
        reasons.append(f'{int(drop)} arrivals dropped')
    if run.get('apiCrashed') and run['apiExit']['at'] / 1000 <= hi + 1:
        reasons.append('API process died')
    verdict = 'broken' if reasons else 'degraded' if worst_p95 > 1000 else 'ok'
    if verdict == 'degraded':
        reasons.append(f'a page p95 at {worst_p95 / 1000:.1f} s')
    out.append({
        'step': step, 'label': label_of(step), 'verdict': verdict, 'why': reasons, 'seconds': secs, 'offeredPerS': offered,
        'scenarios': scen_out, 'droppedArrivals': int(drop), 'checksFailed': fails, 'checks': total,
        'non2xx': dict(sorted(statuses[step].items(), key=lambda x: -x[1])[:8]),
        'health': {'p50': r1(pct(health_ms[step], .5)), 'p95': r1(health_p95), 'max': r1(max(health_ms[step], default=0)), 'failed': health_bad[step]},
        'slowestRequests': [{'name': n, 'p95': r1(p), 'n': c} for n, p, c in slow],
        'server': {'requests': len(srv), 'p50': r1(pct(srv_ms, .5)), 'p95': r1(pct(srv_ms, .95)), 'max': max(srv_ms, default=None), 'status5xx': sum(1 for a in srv if a[2] >= 500)},
        'api': {'cpuAvg': stat(pr, 'cpuPct', mean), 'cpuMax': stat(pr, 'cpuPct', max), 'eluAvg': stat(pr, 'elu', lambda x: 100 * mean(x)),
                'lagP99Max': stat(pr, 'lagP99', max), 'lagMax': stat(pr, 'lagMax', max), 'rssMax': stat(pr, 'rssMb', max), 'heapMax': stat(pr, 'heapMb', max),
                'poolBusyAvg': stat(pr, 'poolBusyAvg', mean), 'poolBusyMax': stat(pr, 'poolBusyMax', max), 'poolWaitingMax': stat(pr, 'poolWaitingMax', max)},
        'pg': {'activeAvg': stat(pgs, 'active', mean), 'activeMax': stat(pgs, 'active', max), 'connMax': stat(pgs, 'total', max), 'lockWaitMax': stat(pgs, 'lockWait', max),
               'longestActiveMs': stat(pgs, 'longestActiveMs', max), 'cpuAvg': stat(dk, 'pgCpuPct', mean), 'cpuMax': stat(dk, 'pgCpuPct', max)},
    })

(d / 'analysis.json').write_text(json.dumps({'run': run, 'steps': out}, indent=1))

f = lambda x: '' if x is None else (f'{x:g}' if isinstance(x, (int, float)) else str(x))
lines = [f"# {run['label']}: {scenario} {' '.join(f'{k}={v}' for k, v in settings.items() if not k.startswith('API_'))}".rstrip(), '']
api_set = {k: v for k, v in settings.items() if k.startswith('API_')}
if api_set:
    lines += [f"API settings: {api_set}", '']
if run.get('apiCrashed'):
    lines += [f"The API process died: {run['apiExit']}", '']
main = 'main' if scenario != 'exports' else 'base'
lines += ['| step | verdict | done/s | page p50 | p95 | p99 | failed checks | dropped | health p95 / max | API CPU avg / max | loop busy | loop lag p99 / max | RSS max MB | pool busy avg / max (waiting) | PG CPU avg / max | server p95 |',
          '|' + '---|' * 16]
for s in out:
    g = s['scenarios'].get(main, {})
    a, p = s['api'], s['pg']
    lines.append(f"| {s['label']} | {s['verdict']} | {f(g.get('perS'))} | {f(g.get('p50'))} | {f(g.get('p95'))} | {f(g.get('p99'))} | {s['checksFailed']} / {s['checks']} | {s['droppedArrivals']} | "
                 f"{f(s['health']['p95'])} / {f(s['health']['max'])} | {f(a['cpuAvg'])} / {f(a['cpuMax'])} | {f(a['eluAvg'])}% | {f(a['lagP99Max'])} / {f(a['lagMax'])} | {f(a['rssMax'])} | "
                 f"{f(a['poolBusyAvg'] if a['poolBusyAvg'] is not None else p['activeAvg'])} / {f(a['poolBusyMax'] if a['poolBusyMax'] is not None else p['activeMax'])} ({f(a['poolWaitingMax'])}) | {f(p['cpuAvg'])} / {f(p['cpuMax'])} | {f(s['server']['p95'])} |")
lines += ['', 'Times in ms. "done/s" counts the pages finished in the step; "loop busy" is the event loop\'s utilisation.', '']
for s in out:
    lines.append(f"## {s['label']}: {s['verdict']}{' (' + '; '.join(s['why']) + ')' if s['why'] else ''}")
    for scen, g in s['scenarios'].items():
        lines.append(f"- {scen}: " + ', '.join(f"{pg_} p95 {f(v['p95'])}" + (f" ({v['failed']} failed)" if v['failed'] else '') for pg_, v in sorted(g['byPage'].items(), key=lambda x: -(x[1]['p95'] or 0))))
    lines.append('- slowest requests (p95): ' + ', '.join(f"{r['name']} {f(r['p95'])}" for r in s['slowestRequests']))
    if s['non2xx']:
        lines.append('- not 2xx: ' + ', '.join(f'{k} ×{v}' for k, v in s['non2xx'].items()))
    lines.append('')
(d / 'analysis.md').write_text('\n'.join(lines) + '\n')
print('\n'.join(lines[: 4 + len(out)]))
