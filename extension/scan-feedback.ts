/** Popup-only scan feedback: no page injection, network, or synthetic progress. */
export function scanFeedback(host: HTMLElement) {
  host.classList.add('scan-feedback');
  host.hidden = true;
  host.setAttribute('role', 'status');
  host.setAttribute('aria-live', 'polite');
  host.innerHTML = `<span class="scan-status-dot" aria-hidden="true"></span><div><strong>Scanning your page</strong><span class="scan-feedback-note">Local scan in progress</span></div>`;
  return {
    start() { host.hidden = false; host.parentElement?.setAttribute('aria-busy', 'true'); },
    stop() { host.hidden = true; host.parentElement?.setAttribute('aria-busy', 'false'); },
  };
}

export function revealScanResult(element: HTMLElement) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  element.animate([{ opacity: 0, transform: 'translateY(7px)' }, { opacity: 1, transform: 'translateY(0)' }],
    { duration: 280, easing: 'cubic-bezier(.2,.7,.2,1)' });
}
