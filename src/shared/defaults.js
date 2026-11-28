// Shared by the content scripts, the popup and the service worker.
// Plain script (no modules) so every context can load it the same way.
globalThis.ADM_DEFAULTS = Object.freeze({
  enabled: true,          // master switch
  schedule: 'always',     // 'always' | 'system' (only when macOS/Windows is in Dark Mode)
  theme: 'dark',          // 'dark' | 'dim' | 'black'
  contrast: 'standard',   // 'standard' (WCAG AA 4.5:1) | 'high' (WCAG AAA 7:1)
  dimImages: false,       // tone down bright photos
  useSiteDark: true,      // leave already-dark sites alone, prefer a site's own dark theme
  respectOptOut: true,    // honor <meta name="color-scheme" content="only light">
  disabledSites: []       // hostnames (without www.) where the extension is off
});

globalThis.ADM_siteKey = function (hostname) {
  return String(hostname || '').toLowerCase().replace(/^www\./, '');
};
