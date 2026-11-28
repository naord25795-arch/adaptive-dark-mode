// Adaptive Dark Mode — service worker.
// Fetches cross-origin stylesheets the page itself can read but a content
// script can't, classifies cross-origin logo images, handles the keyboard
// shortcut and keeps the toolbar icon in sync.
importScripts('shared/defaults.js', 'content/color.js');

const C = globalThis.ADM.color;
const DEFAULTS = globalThis.ADM_DEFAULTS;
const siteKey = globalThis.ADM_siteKey;

const ICON_ON = { 16: 'icons/on-16.png', 32: 'icons/on-32.png', 48: 'icons/on-48.png', 128: 'icons/on-128.png' };
const ICON_OFF = { 16: 'icons/off-16.png', 32: 'icons/off-32.png', 48: 'icons/off-48.png', 128: 'icons/off-128.png' };

// Settings sync across devices; the per-site list is local (no 8 KB sync cap).
async function getSettings() {
  const [sync, local] = await Promise.all([chrome.storage.sync.get(null), chrome.storage.local.get('disabledSites')]);
  return { ...DEFAULTS, ...sync, disabledSites: local.disabledSites || sync.disabledSites || [] };
}

// ------------------------------------------------------------ install
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  const current = await chrome.storage.sync.get(null);
  const { disabledSites: legacy, ...rest } = { ...DEFAULTS, ...current };
  await chrome.storage.sync.set(rest);
  const local = await chrome.storage.local.get('disabledSites');
  if (!local.disabledSites) await chrome.storage.local.set({ disabledSites: legacy || [] });
  if ('disabledSites' in current) await chrome.storage.sync.remove('disabledSites');
  if (reason !== 'install' && reason !== 'update') return;
  // Make it work in tabs that were already open, without a reload.
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*', 'file:///*'] });
  for (const tab of tabs) {
    const target = { tabId: tab.id, allFrames: true };
    chrome.scripting.executeScript({ target, files: ['content/page-hooks.js'], world: 'MAIN' }).catch(() => {});
    chrome.scripting.executeScript({
      target,
      files: ['shared/defaults.js', 'content/color.js', 'content/css-engine.js', 'content/dom-engine.js', 'content/main.js']
    }).catch(() => {});
  }
  refreshAllIcons();
});

// ------------------------------------------------------- fetch helpers
// Only cookie-less requests to public hosts, only real stylesheets / images,
// size-capped. A public page can never use this to read your local network.
const cssCache = new Map();
const imgCache = new Map();
const MAX_CSS = 6 * 1024 * 1024;
const MAX_IMG = 3 * 1024 * 1024;

function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || /\.(localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/.test(h)) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(':')) return h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:');
  return !h.includes('.'); // single-label names resolve on the local network
}
// The target must be public, unless the page itself is on a private host
// (an intranet page loading its own intranet stylesheet).
function allowed(url, sender) {
  let u;
  try { u = new URL(url); } catch (_) { return false; }
  if (!/^https?:$/.test(u.protocol)) return false;
  if (!isPrivateHost(u.hostname)) return true;
  try { return isPrivateHost(new URL(sender.origin || sender.url).hostname); } catch (_) { return false; }
}

async function fetchCss(url, sender) {
  if (!allowed(url, sender)) return { ok: false };
  if (cssCache.has(url)) return cssCache.get(url);
  let out = { ok: false };
  try {
    const res = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
    const type = (res.headers.get('content-type') || '').toLowerCase();
    const len = Number(res.headers.get('content-length') || 0);
    // Chrome itself only applies cross-origin stylesheets served as text/css.
    if (res.ok && type.startsWith('text/css') && len <= MAX_CSS && allowed(res.url, sender)) {
      const text = await res.text();
      if (text.length <= MAX_CSS) out = { ok: true, text, url: res.url };
    }
  } catch (_) { /* network error → leave the sheet as is */ }
  if (cssCache.size > 200) cssCache.clear();
  cssCache.set(url, out);
  return out;
}

async function analyzeImage(url, sender) {
  if (!allowed(url, sender)) return { dark: false };
  if (imgCache.has(url)) return imgCache.get(url);
  let out = { dark: false };
  try {
    const res = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && type.startsWith('image/') && allowed(res.url, sender)) {
      const blob = await res.blob();
      if (blob.size <= MAX_IMG) {
        if (type.includes('svg')) {
          out = { dark: C.svgTextIsDark(await blob.text()) };
        } else {
          // Decode straight to a thumbnail; huge dimensions never hit memory in full.
          const bmp = await createImageBitmap(blob, { resizeWidth: 48, resizeHeight: 48, resizeQuality: 'low' });
          const k = Math.min(1, 48 / Math.max(bmp.width, bmp.height));
          const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
          const ctx = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true });
          ctx.drawImage(bmp, 0, 0, w, h);
          out = { dark: C.classifyPixels(ctx.getImageData(0, 0, w, h).data) };
          bmp.close();
        }
      }
    }
  } catch (_) { /* undecodable → leave it */ }
  if (imgCache.size > 500) imgCache.clear();
  imgCache.set(url, out);
  return out;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || !sender.tab || sender.id !== chrome.runtime.id) return;
  if (msg.type === 'adm:fetch-css') { fetchCss(String(msg.url), sender).then(reply); return true; }
  if (msg.type === 'adm:analyze-image') { analyzeImage(String(msg.url), sender).then(reply); return true; }
});

// --------------------------------------------------- shortcut + icons
function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') return 'file';
    return /^https?:$/.test(u.protocol) ? siteKey(u.hostname) : '';
  } catch (_) { return ''; }
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-site') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const host = tab && hostOf(tab.url);
  if (!host) return;
  const s = await getSettings();
  const list = new Set(s.disabledSites);
  if (list.has(host)) list.delete(host); else list.add(host);
  await chrome.storage.local.set({ disabledSites: [...list] });
});

async function refreshIcon(tabId, url) {
  const s = await getSettings();
  const host = hostOf(url || '');
  const on = s.enabled && !(host && s.disabledSites.includes(host));
  chrome.action.setIcon({ tabId, path: on ? ICON_ON : ICON_OFF }).catch(() => {});
}
async function refreshAllIcons() {
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) refreshIcon(t.id, t.url);
}

chrome.tabs.onUpdated.addListener((tabId, info, tab) => { if (info.url || info.status === 'loading') refreshIcon(tabId, tab.url); });
chrome.tabs.onActivated.addListener(({ tabId }) => chrome.tabs.get(tabId).then((t) => refreshIcon(tabId, t.url)).catch(() => {}));
chrome.storage.onChanged.addListener((c, area) => { if (area === 'sync' || area === 'local') refreshAllIcons(); });
chrome.runtime.onStartup.addListener(refreshAllIcons);
