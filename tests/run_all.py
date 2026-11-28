#!/usr/bin/env python3
"""Adaptive Dark Mode — full test run.

Loads the extension (src/ by default) in a real Chromium, opens every fixture page and
checks the result. Exit code 0 = every check passed. See docs/TESTS.md.

  python3 tests/run_all.py                    test src/
  python3 tests/run_all.py --ext releases/1.0.1/adaptive-dark-mode-1.0.1
                                              test a built release (also checks the pinned ID)
  python3 tests/run_all.py --only basic,vars  run some page checks only (no settings/perf steps)
  python3 tests/run_all.py --quick            skip the heavy performance page

Needs Python Playwright and a Chromium that still accepts --load-extension: Chrome for
Testing (set CHROME_PATH, found automatically at /usr/bin/google-chrome in Claude's cloud
workspace) or Playwright's own Chromium (`python3 -m playwright install chromium`).
Branded Google Chrome 137+ ignores --load-extension and can't be used.
Ports 8001 (the "site") and 8002 (a second origin, the "cdn") must be free.
"""
import argparse, asyncio, base64, hashlib, json, os, random, shutil, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SITE = os.path.join(HERE, 'fixtures', 'site')
CDN = os.path.join(HERE, 'fixtures', 'cdn')

# ---------------------------------------------------------------- page-side measuring
# Runs in the page's own world: reads computed styles the way the user sees them.
CHECK_JS = r"""
(ids) => {
  const lin = v => { v/=255; return v<=0.04045? v/12.92 : Math.pow((v+0.055)/1.055,2.4); };
  const lum = c => 0.2126*lin(c[0])+0.7152*lin(c[1])+0.0722*lin(c[2]);
  const parse = s => { const m = s.match(/[\d.]+/g); if(!m) return null; return [+m[0],+m[1],+m[2], m.length>3? +m[3] : 1]; };
  const over = (t,b) => [t[0]*t[3]+b[0]*(1-t[3]), t[1]*t[3]+b[1]*(1-t[3]), t[2]*t[3]+b[2]*(1-t[3]), 1];
  const parentOf = el => el.parentElement || (el.parentNode && el.parentNode.host) || null;
  function bgOf(el){
    const layers=[]; let img=false;
    for (let e=el; e; e=parentOf(e)) {
      const cs=getComputedStyle(e); const c=parse(cs.backgroundColor);
      if (cs.backgroundImage!=='none' && cs.backgroundImage.includes('url(') && (!c||c[3]<.5)) { img=true; break; }
      if (c && c[3]>0) { layers.push(c); if (c[3]>=.999) break; }
    }
    let base=[255,255,255,1];
    const rc=parse(getComputedStyle(document.documentElement).backgroundColor);
    if (rc && rc[3]>0) base = rc; else { const bc=parse(getComputedStyle(document.body).backgroundColor); if (bc && bc[3]>0) base = bc; }
    for (let i=layers.length-1;i>=0;i--) base = over(layers[i], base);
    return {c: base, img};
  }
  const ratio = (a,b) => (Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05);
  function find(id){ let el=document.getElementById(id); if (el) return el;
    for (const h of document.querySelectorAll('*')) if (h.shadowRoot) { el = h.shadowRoot.getElementById(id); if (el) return el; }
    return null; }
  const res = {els:{}};
  for (const id of ids) {
    const el = find(id); if (!el) { res.els[id] = null; continue; }
    const cs = getComputedStyle(el); const fg = parse(cs.color); const bg = bgOf(el);
    res.els[id] = {color: cs.color, bg: cs.backgroundColor, bgL: lum(parse(cs.backgroundColor)||[0,0,0]),
      effL: lum(bg.c), img: bg.img, ratio: +ratio(over(fg,bg.c), bg.c).toFixed(2), filter: cs.filter,
      borderTop: cs.borderTopWidth, attrs: Object.fromEntries([...el.attributes].filter(a=>a.name.startsWith('data-adm')).map(a=>[a.name,a.value]))};
  }
  const fails=[]; let total=0;
  function sweep(root){
    const tw=document.createTreeWalker(root, NodeFilter.SHOW_TEXT); const seen=new Set(); let n;
    while((n=tw.nextNode())){ if(!/\S/.test(n.data)) continue; const el=n.parentElement; if(!el||seen.has(el)) continue; seen.add(el);
      if (['SCRIPT','STYLE','TITLE'].includes(el.tagName)) continue;
      const cs=getComputedStyle(el); if (cs.display==='none') continue;
      const fg=parse(cs.color); const bg=bgOf(el); if (bg.img) continue; total++;
      const r=ratio(over(fg,bg.c),bg.c); const size=parseFloat(cs.fontSize), w=parseInt(cs.fontWeight);
      const target=(size>=24||(size>=18.66&&w>=700))?3:4.5;
      if (r<target-0.05) fails.push({text:n.data.trim().slice(0,40), r:+r.toFixed(2), color:cs.color});
    }
    for (const h of root.querySelectorAll('*')) if (h.shadowRoot) sweep(h.shadowRoot);
  }
  sweep(document.body);
  res.total = total; res.fails = fails;
  const h = getComputedStyle(document.documentElement), b = getComputedStyle(document.body);
  res.htmlBg = h.backgroundColor; res.scheme = h.colorScheme; res.bodyBg = b.backgroundColor;
  res.pageL = lum(bgOf(document.body).c);
  res.ourAttrs = document.querySelectorAll('[data-adm-i],[data-adm-c],[data-adm-b],[data-adm-inv],[data-adm-lift],[data-adm-ib],[data-adm-ic]').length;
  return res;
}
"""

STATUS_JS = """async (frag) => { const tabs = await chrome.tabs.query({}); const tab = tabs.find(x => (x.url||'').includes(frag));
  if (!tab) return {mode: 'NO TAB'};
  try { return await chrome.tabs.sendMessage(tab.id, {type:'adm:status'}, {frameId:0}); } catch(e) { return {mode: 'ERR ' + e.message}; } }"""

DARK = 0.03      # relative luminance: "this surface is dark" (≈ #333 and below)


class Report:
    def __init__(self):
        self.rows = []

    def check(self, area, name, ok, detail=''):
        self.rows.append((area, name, bool(ok), detail))
        mark = 'PASS' if ok else 'FAIL'
        print(f'  {mark}  {area}: {name}' + (f'  ({detail})' if detail and not ok else ''))
        return ok

    @property
    def failed(self):
        return [r for r in self.rows if not r[2]]


# ---------------------------------------------------------------- per-page expectations
def expect_basic(R, a, s, e):
    R.check(a, 'black logo (same-origin PNG) inverted', 'data-adm-inv' in e['logo']['attrs'])
    R.check(a, 'black logo (cross-origin PNG) inverted', 'data-adm-inv' in e['logo-cdn']['attrs'])
    R.check(a, 'colorful logo left alone', 'data-adm-inv' not in e['logo-color']['attrs'])
    R.check(a, 'black inline SVG icon inverted', 'data-adm-inv' in e['icon-black']['attrs'])
    R.check(a, 'currentColor / multi-color SVG left alone', 'data-adm-inv' not in e['icon-current']['attrs'] and 'data-adm-inv' not in e['icon-multi']['attrs'])
    R.check(a, 'photo left alone', e['photo']['filter'] == 'none')
    R.check(a, 'raised card lifted', 'data-adm-lift' in e['card']['attrs'])
    R.check(a, 'text on a light photo keeps its original dark color', e['on-photo']['img'] and e['on-photo']['color'] == 'rgb(34, 34, 34)', e['on-photo']['color'])
    R.check(a, 'inline-styled white box is dark', e['inline']['bgL'] < DARK, e['inline']['bg'])
    R.check(a, 'legacy bgcolor table is dark', e['legacy']['bgL'] < DARK, e['legacy']['bg'])
    R.check(a, 'brand blue button keeps a blue hue', 'rgb(0, 96, 208)' == e['btn']['bg'] or e['btn']['bg'].startswith('rgb(0,'), e['btn']['bg'])


def expect_vars(R, a, s, e):
    for k in ['panel', 'shad', 'bs', 'short']:
        R.check(a, f'{k}: color from CSS variables is dark', e[k]['bgL'] < DARK, e[k]['bg'])
    R.check(a, 'inline var override (light yellow) is dark', e['inline-var']['bgL'] < DARK, e['inline-var']['bg'])


def expect_crossorigin(R, a, s, e):
    R.check(a, 'cross-origin stylesheet adapted', e['xo']['bgL'] < DARK, e['xo']['bg'])
    R.check(a, '@import inside it adapted', e['imported']['bgL'] < DARK, e['imported']['bg'])


def expect_shadow(R, a, s, e):
    for k, label in [('inner', 'style element in shadow root'), ('lit', 'adoptedStyleSheets, defined late'), ('dsd', 'declarative shadow DOM')]:
        R.check(a, label, e[k] and e[k]['bgL'] < DARK, e[k] and e[k]['bg'])


def expect_cssinjs(R, a, s, e):
    R.check(a, 'insertRule rule adapted', e['emo-el']['bgL'] < DARK, e['emo-el']['bg'])
    R.check(a, 'late rule + element adapted', e['emo-late'] and e['emo-late']['bgL'] < DARK, e['emo-late'] and e['emo-late']['bg'])


def expect_tailwind(R, a, s, e):
    R.check(a, 'bg-white card (rgb / var(--tw-bg-opacity)) is dark', e['tw-card']['bgL'] < DARK, e['tw-card']['bg'])
    R.check(a, 'green badge stays green-tinted', 'rgb(' in e['tw-badge']['bg'] and e['tw-badge']['bgL'] < DARK, e['tw-badge']['bg'])


def expect_review(R, a, s, e):
    R.check(a, '@import cycle: sheet still adapted', e['cyc']['bgL'] < DARK, e['cyc']['bg'])
    R.check(a, 'malformed earlier sheet: later override still applied', e['z']['bgL'] < DARK, e['z']['bg'])
    R.check(a, 'shorthand override keeps a later border-width: 0', e['flat']['borderTop'] == '0px', e['flat']['borderTop'])
    R.check(a, '.active tab re-checked (rescue removed, readable)', 'data-adm-b' not in e['tab']['attrs'] and e['tab']['ratio'] >= 4.45, str(e['tab']))
    R.check(a, 'script-animated inline color uses the attribute path', 'data-adm-ib' in e['anim']['attrs'] and 'data-adm-i' not in e['anim']['attrs'], str(e['anim']['attrs']))
    R.check(a, 'a page-sent fake "adm:instance" event does not switch it off', s.get('mode') == 'adaptive', s.get('mode'))


def expect_darkhero(R, a, s, e):
    R.check(a, 'black first-screen tile stays black', e['hero']['bg'] == 'rgb(0, 0, 0)', e['hero']['bg'])
    R.check(a, 'light product tile below it is dark', e['light-tile']['bgL'] < DARK, e['light-tile']['bg'])
    R.check(a, 'footer is dark', e['footer']['bgL'] < DARK, e['footer']['bg'])


PAGES = [
    # name, expected mode, ids to measure, extra checks, wait seconds
    ('basic', 'adaptive', ['logo', 'logo-cdn', 'logo-color', 'icon-black', 'icon-current', 'icon-multi', 'photo', 'card', 'on-photo', 'inline', 'legacy', 'btn'], expect_basic, 3),
    ('vars', 'adaptive', ['panel', 'shad', 'bs', 'short', 'inline-var'], expect_vars, 2.5),
    ('crossorigin', 'adaptive', ['xo', 'imported'], expect_crossorigin, 3),
    ('shadow', 'adaptive', ['inner', 'lit', 'dsd'], expect_shadow, 3),
    ('cssinjs', 'adaptive', ['emo-el', 'emo-late'], expect_cssinjs, 3),
    ('tailwind', 'adaptive', ['tw-card', 'tw-badge'], expect_tailwind, 2.5),
    ('bootstrap', 'adaptive', [], None, 3),
    ('bulma', 'native', [], None, 3),
    ('dark', 'already-dark', [], None, 2.5),
    ('native', 'native', [], None, 2.5),
    ('optout', 'opt-out', [], None, 2.5),
    ('iframe', 'adaptive', [], None, 3),
    ('review', 'adaptive', ['cyc', 'z', 'flat', 'tab', 'anim'], expect_review, 5),
    # 1.0.1: a dark first screen doesn't make a light page "already dark" (apple.com)
    ('darkhero', 'adaptive', ['hero', 'light-tile', 'footer'], expect_darkhero, 3),
    ('darkapp', 'already-dark', [], None, 2.5),
    ('darksections', 'already-dark', [], None, 2.5),
]


def make_perf_page(path):
    """A deliberately heavy page: 6,000 rules, 400 variables, 4,000 rows, 300 web components."""
    random.seed(1)
    css = [':root{' + ''.join(f'--c{i}:#{random.randint(0, 0xffffff):06x};' for i in range(400)) + '}']
    for i in range(6000):
        css.append(f'.r{i}{{background:var(--c{i % 400});color:#{random.randint(0, 0x555555):06x};border:1px solid #{random.randint(0xcccccc, 0xffffff):06x};padding:2px}}')
        if i % 10 == 0:
            css.append(f'@media (max-width:{600 + i % 300}px){{.r{i}:hover{{background:#f{i % 10}f{i % 10}f{i % 10}}}}}')
    body = ''.join(f'<div class="r{i % 6000}">Row {i} lorem ipsum dolor <b>sit</b> amet <span style="color:#{random.randint(0, 0x666666):06x}">inline {i}</span></div>' for i in range(4000))
    comps = ('<script>customElements.define("x-c",class extends HTMLElement{constructor(){super();'
             'this.attachShadow({mode:"open"}).innerHTML="<style>p{background:#fafafa;color:#333;margin:0}</style><p>shadow item</p>"}})</script>' + '<x-c></x-c>' * 300)
    with open(path, 'w') as f:
        f.write(f'<!doctype html><html><head><meta charset="utf-8"><title>Perf</title><style>body{{background:#fff;color:#111;font:13px system-ui}}{"".join(css)}</style></head><body>{comps}{body}</body></html>')


def pick_chrome():
    if os.environ.get('CHROME_PATH'):
        return os.environ['CHROME_PATH']
    cand = '/usr/bin/google-chrome'
    if os.path.exists(cand):
        try:
            if 'for Testing' in subprocess.run([cand, '--version'], capture_output=True, text=True, timeout=10).stdout:
                return cand
        except Exception:
            pass
    return None  # Playwright's bundled Chromium


def pinned_id(ext):
    with open(os.path.join(ext, 'manifest.json')) as f:
        m = json.load(f)
    if 'key' not in m:
        return None
    h = hashlib.sha256(base64.b64decode(m['key'])).hexdigest()[:32]
    return ''.join(chr(97 + int(c, 16)) for c in h)


async def run(args):
    from playwright.async_api import async_playwright
    R = Report()
    ext = os.path.abspath(args.ext)
    site_dir = tempfile.mkdtemp(prefix='adm-site-')
    shutil.copytree(SITE, site_dir, dirs_exist_ok=True)
    if not args.quick and not args.only:
        make_perf_page(os.path.join(site_dir, 'perf.html'))
    servers = [subprocess.Popen([sys.executable, '-m', 'http.server', port, '-d', d], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
               for port, d in (('8001', site_dir), ('8002', CDN))]
    profile = tempfile.mkdtemp(prefix='adm-profile-')
    exceptions = []
    t_start = time.time()
    try:
        time.sleep(0.8)
        async with async_playwright() as p:
            ctx = await p.chromium.launch_persistent_context(
                profile, executable_path=pick_chrome(), headless=False,
                args=['--headless=new', f'--disable-extensions-except={ext}', f'--load-extension={ext}', '--no-first-run', '--no-sandbox'],
                viewport={'width': 1100, 'height': 800})
            sw = ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker', timeout=15000)
            ext_id = sw.url.split('/')[2]
            print(f'Extension {ext}\n  id {ext_id}\n')
            want = pinned_id(ext)
            if want:
                R.check('load', 'extension ID matches the pinned key', ext_id == want, f'{ext_id} != {want}')

            async def open_page(name, wait):
                page = await ctx.new_page()
                cdp = await ctx.new_cdp_session(page)
                cdp.on('Runtime.exceptionThrown', lambda ev, n=name: exceptions.append(
                    (n, ev['exceptionDetails'].get('exception', {}).get('description', ev['exceptionDetails'].get('text', ''))[:200])))
                await cdp.send('Runtime.enable')
                await page.goto(f'http://localhost:8001/{name}.html')
                await asyncio.sleep(wait)
                return page

            only = set(args.only.split(',')) if args.only else None
            for name, mode, ids, extra, wait in PAGES:
                if only and name not in only:
                    continue
                print(f'[{name}]')
                page = await open_page(name, wait)
                st = await sw.evaluate(STATUS_JS, f'{name}.html')
                res = await page.evaluate(CHECK_JS, ids)
                R.check(name, f'mode is "{mode}"', st.get('mode') == mode, st.get('mode'))
                R.check(name, f'every text element readable ({res["total"]} checked)', not res['fails'], json.dumps(res['fails'][:3]))
                if mode in ('adaptive', 'native'):
                    R.check(name, 'page background is dark', res['pageL'] < DARK, f'L={res["pageL"]:.3f}')
                if mode in ('already-dark', 'opt-out'):
                    R.check(name, 'page left exactly as designed (no attributes, no sheets)', res['ourAttrs'] == 0 and st.get('roots') == 0, f'{res["ourAttrs"]} attrs')
                if name == 'iframe':
                    fr = page.frames[1] if len(page.frames) > 1 else None
                    fres = fr and await fr.evaluate(CHECK_JS, ['w'])
                    R.check(name, 'cross-origin iframe adapted and readable', fres and fres['els']['w']['bgL'] < DARK and not fres['fails'], fres and fres['els']['w'])
                if extra:
                    missing = [k for k in ids if res['els'].get(k) is None]
                    if missing:
                        R.check(name, 'fixture elements found', False, ', '.join(missing))
                    else:
                        extra(R, name, st, res['els'])
                await page.close()

            if not only:
                # ---- live settings
                print('[settings]')
                page = await open_page('dynamic', 3)
                res = await page.evaluate(CHECK_JS, ['toggle', 'late-inline', 'late-dim'])
                R.check('settings', 'class change + late inline elements adapted and readable',
                        not res['fails'] and res['els']['late-inline']['bgL'] < DARK and res['els']['toggle']['bgL'] < DARK, json.dumps(res['fails'][:2]))
                await sw.evaluate("() => chrome.storage.sync.set({theme:'black', contrast:'high'})")
                await asyncio.sleep(1.5)
                res = await page.evaluate(CHECK_JS, [])
                R.check('settings', 'Black + High contrast apply live', res['bodyBg'] == 'rgb(0, 0, 0)' and not res['fails'], res['bodyBg'])
                await sw.evaluate("() => chrome.storage.local.set({disabledSites:['localhost']})")
                await asyncio.sleep(1.2)
                res = await page.evaluate(CHECK_JS, [])
                st = await sw.evaluate(STATUS_JS, 'dynamic.html')
                R.check('settings', 'turning the site off restores it completely', st.get('mode') == 'site-off' and res['ourAttrs'] == 0 and res['bodyBg'] == 'rgb(255, 255, 255)', f'{st.get("mode")} attrs={res["ourAttrs"]}')
                await sw.evaluate("() => Promise.all([chrome.storage.local.set({disabledSites:[]}), chrome.storage.sync.set({theme:'dark', contrast:'standard'})])")
                await asyncio.sleep(2.5)
                st = await sw.evaluate(STATUS_JS, 'dynamic.html')
                R.check('settings', 'turning it back on adapts again', st.get('mode') == 'adaptive', st.get('mode'))
                await page.close()

                # ---- schedule "With system"
                print('[schedule]')
                await sw.evaluate("() => chrome.storage.sync.set({schedule:'system'})")
                page = await ctx.new_page()
                await page.emulate_media(color_scheme='light')
                await page.goto('http://localhost:8001/basic.html')
                await asyncio.sleep(2)
                R.check('schedule', 'With system + macOS Light: waits', (await sw.evaluate(STATUS_JS, 'basic.html')).get('mode') == 'waiting')
                await page.emulate_media(color_scheme='dark')
                await asyncio.sleep(2.5)
                R.check('schedule', 'With system + switch to Dark: adapts live', (await sw.evaluate(STATUS_JS, 'basic.html')).get('mode') == 'adaptive')
                await page.close()
                p2 = await ctx.new_page()
                await p2.emulate_media(color_scheme='dark')
                await p2.goto('http://localhost:8001/native.html')
                await asyncio.sleep(2.5)
                R.check('schedule', 'site with its own dark theme under macOS Dark: already dark', (await sw.evaluate(STATUS_JS, 'native.html')).get('mode') == 'already-dark')
                await p2.close()
                await sw.evaluate("() => chrome.storage.sync.set({schedule:'always'})")

                # ---- performance
                if not args.quick:
                    print('[perf]')
                    page = await ctx.new_page()
                    cdp = await ctx.new_cdp_session(page)
                    await cdp.send('Performance.enable')
                    await page.goto('http://localhost:8001/perf.html', wait_until='load')
                    await asyncio.sleep(6)
                    st = await sw.evaluate(STATUS_JS, 'perf.html')
                    m = {x['name']: x['value'] for x in (await cdp.send('Performance.getMetrics'))['metrics']}
                    res = await page.evaluate(CHECK_JS, [])
                    s = st.get('stats', {})
                    R.check('perf', f'heavy page readable ({res["total"]} text elements)', not res['fails'], f'{len(res["fails"])} fails')
                    R.check('perf', 'longest single regeneration under 600 ms', s.get('maxRegenMs', 9999) < 600, f'{s.get("maxRegenMs")} ms')
                    R.check('perf', 'style recalculation under 5 s in total', m['RecalcStyleDuration'] < 5, f'{m["RecalcStyleDuration"]:.2f} s')
                    print(f'        info: script {m["ScriptDuration"]:.2f} s, style recalc {m["RecalcStyleDuration"]:.2f} s, max regen {s.get("maxRegenMs")} ms, {st.get("roots")} roots')
                    await page.close()

            R.check('all', 'no script exceptions in any page', not exceptions, json.dumps(exceptions[:3]))
            await ctx.close()
    finally:
        for s in servers:
            s.terminate()
        shutil.rmtree(profile, ignore_errors=True)
        shutil.rmtree(site_dir, ignore_errors=True)

    print(f'\n{len(R.rows)} checks, {len(R.failed)} failed, {time.time() - t_start:.0f} s')
    for area, name, ok, detail in R.failed:
        print(f'  FAILED  {area}: {name}  {detail}')
    return 1 if R.failed else 0


if __name__ == '__main__':
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--ext', default=os.path.join(ROOT, 'src'), help='extension folder to test (default: src/)')
    ap.add_argument('--only', default='', help='comma-separated page names')
    ap.add_argument('--quick', action='store_true', help='skip the heavy performance page')
    sys.exit(asyncio.run(run(ap.parse_args())))
