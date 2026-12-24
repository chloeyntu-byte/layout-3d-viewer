// Boot diagnostics: runs first so a failing module still reports to the fallback page.

window.__VL3D_MODULE_STARTED = true;
window.__VL3D_APP_BOOTING = true;
export function recordBootFailure(reason) {
  if (!window.__VL3D_APP_BOOTING) return;
  const message = String(reason?.message || reason || 'The 3D renderer failed during startup');
  const embeddedCode = message.match(/\b(?:VL3D-)?E[0-9]{3,5}\b/i)?.[0] || '';
  const rawCode = String(reason?.code || embeddedCode).toUpperCase();
  window.__VL3D_MODULE_FAILED = true;
  window.__VL3D_FAILURE_MESSAGE = message;
  window.__VL3D_FAILURE_CODE = /^E[0-9]{3,5}$/.test(rawCode) ? `VL3D-${rawCode}` : rawCode;
  window.dispatchEvent(new CustomEvent('vl3d-module-failed', {
    detail: {
      message: window.__VL3D_FAILURE_MESSAGE,
      code: window.__VL3D_FAILURE_CODE,
    },
  }));
}
window.addEventListener('error', (event) => {
  recordBootFailure(event.error || event.message);
});
window.addEventListener('unhandledrejection', (event) => {
  recordBootFailure(event.reason);
});
