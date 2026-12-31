import {
  BUILT_IN_THEME_PRESET_IDS,
  ROOT_ATTRIBUTE,
} from '@sara/contracts/src/appearance-preferences'
import { APPEARANCE_COOKIE_NAME } from '@/lib/appearance-cookie'

export const APPEARANCE_BOOTSTRAP_SCRIPT = String.raw`(() => {
  try {
    const root = document.documentElement;
    const defaults = { p: 'sara-calm', m: 'system', d: 'comfortable', c: 'normal', t: 'normal', r: 'normal', x: 'system', u: null };
    const presets = ${JSON.stringify(BUILT_IN_THEME_PRESET_IDS)};
    const oneOf = (value, allowed) => typeof value === 'string' && allowed.includes(value);
    const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    const parse = (value) => { try { return JSON.parse(value); } catch { return null; } };
    const normalize = (value) => {
      if (!record(value)) return null;
      const customDocument = record(value.customDocument) ? value.customDocument : null;
      const customTheme = customDocument && record(customDocument.customTheme) ? customDocument.customTheme : null;
      const customValid = customTheme && customTheme.version === 1 && oneOf(customTheme.basePresetId, presets) && record(customTheme.light) && record(customTheme.dark);
      const requestedPreset = value.p ?? value.themePreset;
      const preset = requestedPreset === 'custom' ? (customValid ? 'custom' : 'sara-calm') : (oneOf(requestedPreset, presets) ? requestedPreset : 'sara-calm');
      return {
        p: preset,
        m: oneOf(value.m ?? value.theme, ['light','dark','system']) ? (value.m ?? value.theme) : 'system',
        d: (value.d ?? value.density) === 'compact' ? 'compact' : 'comfortable',
        c: oneOf(value.c ?? value.contrastMode, ['normal','high']) ? (value.c ?? value.contrastMode) : 'normal',
        t: oneOf(value.t ?? value.textScale, ['normal','large','x-large']) ? (value.t ?? value.textScale) : 'normal',
        r: oneOf(value.r ?? value.readingSpacing, ['normal','increased']) ? (value.r ?? value.readingSpacing) : 'normal',
        x: oneOf(value.x ?? value.reducedMotion, ['system','always']) ? (value.x ?? value.reducedMotion) : 'system',
        customDocument,
      };
    };
    const cookieName = ${JSON.stringify(APPEARANCE_COOKIE_NAME)};
    const cookiePart = document.cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(cookieName + '='));
    let cookie = null;
    if (cookiePart) {
      const candidate = parse(decodeURIComponent(cookiePart.slice((cookieName + '=').length)));
      const keys = record(candidate) ? Object.keys(candidate) : [];
      const expected = ['v','p','m','d','c','t','r','x','u'];
      const scopeValid = candidate && (candidate.u === null || (typeof candidate.u === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(candidate.u)));
      const fieldsValid = candidate && (candidate.p === 'custom' || oneOf(candidate.p, presets)) && oneOf(candidate.m, ['light','dark','system']) && oneOf(candidate.d, ['comfortable','compact']) && oneOf(candidate.c, ['normal','high']) && oneOf(candidate.t, ['normal','large','x-large']) && oneOf(candidate.r, ['normal','increased']) && oneOf(candidate.x, ['system','always']);
      if (candidate && candidate.v === 1 && keys.length === expected.length && keys.every((key) => expected.includes(key)) && scopeValid && fieldsValid) cookie = candidate;
    }
    const scope = cookie && typeof cookie.u === 'string' ? cookie.u : null;
    const appearanceKey = scope ? 'sara.appearance.v2.user.' + scope : 'sara.appearance.v2.guest';
    const customKey = scope ? 'sara.custom-theme.v1.user.' + scope : 'sara.custom-theme.v1.guest';
    const local = parse(localStorage.getItem(appearanceKey) || 'null');
    const customDocument = parse(localStorage.getItem(customKey) || 'null');
    const candidate = cookie ? { ...local, ...cookie, customDocument } : { ...local, customDocument };
    const state = normalize(candidate) || defaults;
    root.setAttribute(${JSON.stringify(ROOT_ATTRIBUTE.themePreset)}, state.p);
    root.setAttribute(${JSON.stringify(ROOT_ATTRIBUTE.density)}, state.d);
    root.setAttribute(${JSON.stringify(ROOT_ATTRIBUTE.contrast)}, state.c);
    root.setAttribute(${JSON.stringify(ROOT_ATTRIBUTE.textScale)}, state.t);
    root.setAttribute(${JSON.stringify(ROOT_ATTRIBUTE.readingSpacing)}, state.r);
    root.setAttribute(${JSON.stringify(ROOT_ATTRIBUTE.reducedMotion)}, state.x);
    const resolvedMode = state.m === 'system' && window.matchMedia ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : state.m;
    try { localStorage.setItem('theme', state.m); } catch {}
    root.classList.toggle('dark', resolvedMode === 'dark');
    root.style.colorScheme = resolvedMode;
    if (state.p === 'custom' && state.customDocument && record(state.customDocument.cssVariables)) {
      const variables = state.customDocument.cssVariables[resolvedMode];
      if (record(variables)) Object.entries(variables).forEach(([property, value]) => {
        if (!/^--sara-color-[a-z0-9-]+$/.test(property) || typeof value !== 'string') return;
        const match = value.match(/^(\d{1,3}(?:\.\d+)?) (\d{1,3}(?:\.\d+)?)% (\d{1,3}(?:\.\d+)?)%$/);
        if (!match || Number(match[1]) > 360 || Number(match[2]) > 100 || Number(match[3]) > 100) return;
        root.style.setProperty(property, value);
      });
    }
  } catch {}

  // Native browser chrome cannot resolve CSS variables in theme-color. Resolve
  // TopHeader's token after CSS loads and whenever the saved appearance changes.
  const syncChrome = () => {
    const surface = getComputedStyle(document.documentElement)
      .getPropertyValue('--sara-color-bg-surface').trim();
    if (!surface) return;
    const metas = [...document.querySelectorAll('meta[name="theme-color"]')];
    const content = 'hsl(' + surface + ')';
    const keep = new Set();
    for (const schema of ['light', 'dark']) {
      const media = '(prefers-color-scheme: ' + schema + ')';
      let meta = metas.find((candidate) => candidate.getAttribute('data-sara-theme-color') === schema);
      if (!meta) {
        meta = document.createElement('meta');
        meta.setAttribute('name', 'theme-color');
        meta.setAttribute('data-sara-theme-color', schema);
        document.head.append(meta);
      }
      // Both OS selectors use the actual app scheme: a saved dark preference
      // must also paint dark chrome when the phone itself is in light mode.
      if (meta.getAttribute('media') !== media) meta.setAttribute('media', media);
      if (meta.getAttribute('content') !== content) meta.setAttribute('content', content);
      keep.add(meta);
    }
    metas.forEach((meta) => { if (!keep.has(meta)) meta.remove(); });
  };
  new MutationObserver(syncChrome).observe(document.documentElement, {
    attributes: true, attributeFilter: ['class', 'style', ${JSON.stringify(ROOT_ATTRIBUTE.themePreset)}],
  });
  // Next may stream or reconcile route metadata after the initial document.
  // Only metadata insertions trigger cleanup, not ordinary page DOM changes.
  new MutationObserver((records) => {
    if (records.some((record) => [...record.addedNodes].some((node) =>
      node.nodeType === 1 && (node.matches('meta[name="theme-color"]') ||
        node.querySelector('meta[name="theme-color"]'))))) syncChrome();
  }).observe(document.documentElement, { childList: true, subtree: true });
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncChrome, { once: true });
  } else {
    syncChrome();
  }
})();`
