// Adaptive Dark Mode — page-world hooks (runs in the page's own JavaScript world).
// Content scripts can't see stylesheet edits made through the CSSOM (how
// CSS-in-JS libraries like Emotion and styled-components work) or shadow roots
// attached after an element is on the page. These hooks only send a signal;
// they never read or change page data.
(() => {
  'use strict';
  const KEY = '__admHooks__';
  if (window[KEY]) return;
  Object.defineProperty(window, KEY, { value: true });

  let queued = false;
  const notify = () => {
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      document.dispatchEvent(new CustomEvent('adm:css-change'));
    }, 0);
  };

  const wrapMethod = (proto, name) => {
    const desc = proto && Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || typeof desc.value !== 'function') return;
    const orig = desc.value;
    const wrapped = {
      [name](...args) {
        const res = orig.apply(this, args);
        notify();
        if (res && typeof res.then === 'function') res.then(notify, () => {});
        return res;
      }
    }[name];
    try { Object.defineProperty(proto, name, { ...desc, value: wrapped }); } catch (_) { /* frozen */ }
  };
  ['insertRule', 'deleteRule', 'replace', 'replaceSync', 'addRule', 'removeRule']
    .forEach((n) => wrapMethod(window.CSSStyleSheet && CSSStyleSheet.prototype, n));
  if (window.CSSGroupingRule) ['insertRule', 'deleteRule'].forEach((n) => wrapMethod(CSSGroupingRule.prototype, n));

  const ping = (host) => {
    try { host.dispatchEvent(new CustomEvent('adm:shadow', { bubbles: true, composed: true })); } catch (_) { /* */ }
  };

  const wrapSetter = (proto, prop) => {
    const desc = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || !desc.set) return;
    const set = desc.set;
    try {
      Object.defineProperty(proto, prop, {
        ...desc,
        set(v) {
          set.call(this, v);
          notify();
          if (window.ShadowRoot && this instanceof ShadowRoot && this.host) ping(this.host);
        }
      });
    } catch (_) { /* */ }
  };
  wrapSetter(window.Document && Document.prototype, 'adoptedStyleSheets');
  wrapSetter(window.ShadowRoot && ShadowRoot.prototype, 'adoptedStyleSheets');

  const attachDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'attachShadow');
  if (attachDesc && typeof attachDesc.value === 'function') {
    const attach = attachDesc.value;
    try {
      Object.defineProperty(Element.prototype, 'attachShadow', {
        ...attachDesc,
        value: function attachShadow(init) {
          const root = attach.call(this, init);
          if (init && init.mode === 'open') queueMicrotask(() => ping(this));
          return root;
        }
      });
    } catch (_) { /* */ }
  }
})();
