/// <reference lib="dom" />
// The ABEMA sign-in window's bar (abema-approval.ts): Android's heading,
// Return to Tachiai and status line. It runs sandboxed, in its own world, only
// in the bar's static data: page, which runs no script of its own. It exposes
// nothing to the page: it sets the status text main sends, reports the
// content's height (the bottom of the status line, so main sizes the bar to
// show it whole) and reports the Return to Tachiai button. ABEMA's own view
// never gets this preload.
import { ipcRenderer } from 'electron';

if (window.top === window && location.protocol === 'data:') {
  let latest: string | undefined;
  let reported: number | undefined;
  const show = () => {
    const status = document.getElementById('status');
    if (status && latest !== undefined) status.textContent = latest;
  };
  // The status line's size follows its text and the bar's width.
  const measure = () => {
    const status = document.getElementById('status');
    if (!status) return;
    const height = Math.ceil(status.getBoundingClientRect().bottom);
    if (height !== reported) { reported = height; ipcRenderer.send('tachiai:abema-approval:height', height); }
  };
  ipcRenderer.on('tachiai:abema-approval:status', (_event, text: unknown) => {
    if (typeof text === 'string' && text.length <= 512) { latest = text; show(); }
  });
  window.addEventListener('DOMContentLoaded', () => {
    show();
    const status = document.getElementById('status');
    if (status) new ResizeObserver(measure).observe(status);
    document.getElementById('return')?.addEventListener('click', () => ipcRenderer.send('tachiai:abema-approval:return'));
  });
}
