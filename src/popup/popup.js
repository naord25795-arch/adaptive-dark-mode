// Adaptive Dark Mode — popup.
(() => {
  'use strict';
  const DEFAULTS = globalThis.ADM_DEFAULTS;
  const siteKey = globalThis.ADM_siteKey;
  const $ = (id) => document.getElementById(id);

  let settings = { ...DEFAULTS };
  let tab = null;
  let host = '';

  function hostOf(url) {
    try {
      const u = new URL(url);
      if (u.protocol === 'file:') return 'file';
      return /^https?:$/.test(u.protocol) ? siteKey(u.hostname) : '';
    } catch (_) { return ''; }
  }

  const save = (patch) => chrome.storage.sync.set(patch);
  // The per-site list lives in local storage (no 8 KB sync cap).
  const saveSites = (list) => chrome.storage.local.set({ disabledSites: list });
  async function load() {
    const [sync, local] = await Promise.all([chrome.storage.sync.get(null), chrome.storage.local.get('disabledSites')]);
    return { ...DEFAULTS, ...sync, disabledSites: local.disabledSites || sync.disabledSites || [] };
  }

  function render() {
    document.body.classList.toggle('global-off', !settings.enabled);
    $('enabled').checked = settings.enabled;
    $('global-sub').textContent = !settings.enabled ? 'Off everywhere'
      : settings.schedule === 'system' ? 'On when your system is in Dark Mode' : 'On for all websites';

    $('host').textContent = host === 'file' ? 'Local file' : host || 'This page';
    $('site-card').classList.toggle('unavailable', !host);
    $('site-enabled').checked = !!host && !settings.disabledSites.includes(host);
    $('site-enabled').disabled = !host || !settings.enabled;

    for (const seg of document.querySelectorAll('.seg')) {
      const val = settings[seg.dataset.key];
      for (const b of seg.querySelectorAll('button')) {
        const on = b.dataset.value === val;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', String(on));
      }
    }
    for (const k of ['useSiteDark', 'respectOptOut', 'dimImages']) $(k).checked = !!settings[k];
  }

  const STATUS = {
    adaptive: ['ok', 'Adapted for Dark Mode'],
    native: ['ok', "Using this site's own dark theme"],
    'already-dark': ['idle', 'Already dark, left as designed'],
    'opt-out': ['warn', 'This site asks to stay light'],
    'site-off': ['idle', 'Off for this site'],
    off: ['idle', 'Adaptive Dark Mode is off'],
    waiting: ['idle', 'Waiting for system Dark Mode'],
    pending: ['busy', 'Adapting…'],
    starting: ['busy', 'Starting…']
  };

  function plural(n, one, many) { return `${n.toLocaleString()} ${n === 1 ? one : many}`; }

  function showStatus(kind, title, detail) {
    $('dot').className = 'dot ' + kind;
    $('status-title').textContent = title;
    $('status-detail').textContent = detail || '';
  }

  async function refreshStatus() {
    if (!tab || !host) {
      showStatus('idle', "Chrome doesn't allow extensions here", 'Settings still apply to every website.');
      return;
    }
    let res = null;
    try { res = await chrome.tabs.sendMessage(tab.id, { type: 'adm:status' }, { frameId: 0 }); } catch (_) { res = null; }
    if (!res) {
      showStatus('idle', 'Not active on this tab yet', 'Reload the page to start.');
      return;
    }
    const [kind, title] = STATUS[res.mode] || ['idle', res.mode];
    let detail = '';
    const s = res.stats || {};
    if (res.mode === 'adaptive' || res.mode === 'native') {
      const parts = [];
      if (res.mode === 'adaptive') parts.push(plural(s.declarations || 0, 'color rule', 'color rules'));
      if (s.fixed) parts.push(plural(s.fixed, 'contrast fix', 'contrast fixes'));
      if (s.inverted) parts.push(plural(s.inverted, 'logo inverted', 'logos inverted'));
      if (s.lifted) parts.push(plural(s.lifted, 'surface lifted', 'surfaces lifted'));
      detail = parts.join(' · ');
    } else if (res.mode === 'opt-out') {
      detail = 'It declares color-scheme: only light.';
    } else if (res.mode === 'already-dark') {
      detail = 'Turn off "Prefer the site\'s own dark theme" to force it.';
    }
    showStatus(kind, title, detail);
    if (res.mode === 'pending' || res.mode === 'starting') setTimeout(refreshStatus, 400);
  }

  function bind() {
    $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
    $('site-enabled').addEventListener('change', (e) => {
      const list = new Set(settings.disabledSites);
      if (e.target.checked) list.delete(host); else list.add(host);
      saveSites([...list]);
    });
    for (const seg of document.querySelectorAll('.seg')) {
      seg.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (b) save({ [seg.dataset.key]: b.dataset.value });
      });
    }
    for (const k of ['useSiteDark', 'respectOptOut', 'dimImages']) {
      $(k).addEventListener('change', (e) => save({ [k]: e.target.checked }));
    }
    $('shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync' && area !== 'local') return;
      for (const [k, v] of Object.entries(changes)) if (area === 'sync' || k === 'disabledSites') settings[k] = v.newValue;
      render();
      setTimeout(refreshStatus, 250);
      setTimeout(refreshStatus, 1200);
    });
  }

  async function shortcut() {
    try {
      const cmds = await chrome.commands.getAll();
      const c = cmds.find((x) => x.name === 'toggle-site');
      const el = $('shortcut');
      el.textContent = '';
      if (c && c.shortcut) {
        const k = document.createElement('kbd');
        k.textContent = c.shortcut;
        el.append(k, ' toggles this site');
      } else {
        el.textContent = 'No shortcut set';
      }
    } catch (_) { /* */ }
  }

  async function init() {
    settings = await load();
    const forced = Number(new URLSearchParams(location.search).get('tab')); // for debugging: popup.html?tab=<id>
    if (forced) tab = await chrome.tabs.get(forced).catch(() => null);
    else [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    host = tab ? hostOf(tab.url) : '';
    render();
    bind();
    shortcut();
    refreshStatus();
  }
  init();
})();
