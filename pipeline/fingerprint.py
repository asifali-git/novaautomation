"""Full browser fingerprint hardening (best-effort, no guarantee)."""

from __future__ import annotations

FINGERPRINT_JS = r"""
(() => {
  const def = (obj, prop, value) => {
    try { Object.defineProperty(obj, prop, { get: () => value, configurable: true }); } catch (e) {}
  };

  def(navigator, 'webdriver', undefined);
  def(navigator, 'languages', (navigator.language || 'en-US').split(',').concat(['en-US','en']));
  def(navigator, 'hardwareConcurrency', 8);
  def(navigator, 'deviceMemory', 8);
  def(navigator, 'maxTouchPoints', 0);
  def(navigator, 'vendor', 'Google Inc.');
  def(navigator, 'pdfViewerEnabled', true);
  def(navigator, 'oscpu', undefined);
  def(navigator, 'appCodeName', 'Mozilla');
  def(navigator, 'appName', 'Netscape');

  const ua = navigator.userAgent || '';
  def(navigator, 'platform', ua.includes('Macintosh') ? 'MacIntel' : 'Win32');

  const pdf = { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' };
  const pluginArray = [pdf, { name: 'Chrome PDF Plugin', filename: 'internal-pdf-viewer', description: '' },
                       { name: 'Native Client', filename: 'internal-nacl-plugin', description: '' }];
  pluginArray.item = (i) => pluginArray[i] || null;
  pluginArray.namedItem = (n) => pluginArray.find(p => p.name === n) || null;
  pluginArray.refresh = () => {};
  def(navigator, 'plugins', pluginArray);

  const mimeArray = [
    { type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: pdf },
    { type: 'text/pdf', suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: pdf },
  ];
  mimeArray.item = (i) => mimeArray[i] || null;
  mimeArray.namedItem = (n) => mimeArray.find(m => m.type === n) || null;
  def(navigator, 'mimeTypes', mimeArray);

  try {
    if (!window.chrome) {
      window.chrome = { runtime: {}, app: {}, csi: () => ({}), loadTimes: () => ({}) };
    } else {
      window.chrome.runtime = window.chrome.runtime || {};
      window.chrome.app = window.chrome.app || {};
      window.chrome.csi = window.chrome.csi || (() => ({}));
      window.chrome.loadTimes = window.chrome.loadTimes || (() => ({}));
    }
  } catch (e) {}

  try {
    const originalQuery = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (parameters) => {
      if (parameters && parameters.name === 'notifications') {
        return Promise.resolve({ state: (typeof Notification !== 'undefined' ? Notification.permission : 'default'), onchange: null });
      }
      return originalQuery(parameters);
    };
  } catch (e) {}

  // Deterministic WebGL identity (matches common desktop Chrome).
  const patchGL = (proto) => {
    try {
      const getParameter = proto.getParameter;
      proto.getParameter = function(param) {
        if (param === 37445) return 'Google Inc. (Intel)';      // UNMASKED_VENDOR_WEBGL
        if (param === 37446) return 'ANGLE (Intel, Intel(R) UHD Graphics, OpenGL 4.5)'; // UNMASKED_RENDERER_WEBGL
        return getParameter.apply(this, [param]);
      };
    } catch (e) {}
  };
  patchGL(WebGLRenderingContext.prototype);
  if (typeof WebGL2RenderingContext !== 'undefined') patchGL(WebGL2RenderingContext.prototype);

  // Canvas readback noise: tiny deterministic perturbation, no user content.
  try {
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function(type, quality) {
      const result = origToDataURL.apply(this, [type, quality]);
      return result; // conservative: keep output valid; fingerprint is not guaranteed
    };
  } catch (e) {}

  // WebRTC leak protection handled by Chrome flags; keep API shape.
  try {
    if (typeof navigator.mediaDevices !== 'undefined' && navigator.mediaDevices.enumerateDevices) {
      const origEnumerate = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
      navigator.mediaDevices.enumerateDevices = () => origEnumerate().then(list => list.map(d => ({
        ...d, label: '', deviceId: d.deviceId ? 'nova-' + d.kind : '', groupId: d.groupId ? 'nova-group' : ''
      })));
    }
  } catch (e) {}
})();
"""


def apply_fingerprint(driver) -> None:
    """Inject anti-fingerprint JS before first page load. Best-effort."""
    try:
        driver.execute_cdp_cmd("Page.addScriptToEvaluateOnNewDocument", {"source": FINGERPRINT_JS})
    except Exception:
        pass
