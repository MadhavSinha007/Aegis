/** Self-contained injected visual prelude. Removed BEFORE observation/capture. */
export async function paintScanPrelude(): Promise<void> {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const host = document.createElement('div');
  host.setAttribute('data-aegis-scan-effect', '');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;contain:strict;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100%;height:100%;pointer-events:none;';
  shadow.append(canvas);
  const width = innerWidth, height = innerHeight, scale = Math.min(devicePixelRatio || 1, 1.5);
  canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(scale, scale);
  document.documentElement.append(host);
  await new Promise<void>(resolve => {
    let frame = 0, finished = false;
    const start = performance.now(), duration = 1250;
    const clean = () => { if (finished) return; finished = true; cancelAnimationFrame(frame); clearTimeout(timer); host.remove(); removeEventListener('pagehide', clean); resolve(); };
    const timer = setTimeout(clean, 1500); // Background tabs must not retain a paused canvas.
    addEventListener('pagehide', clean, { once: true });
    function draw(now: number) {
      const t = Math.min(1, (now - start) / duration);
      if (t >= 1) { clean(); return; }
      const alpha = Math.min(1, t * 8, (1 - t) * 5);
      ctx!.clearRect(0, 0, width, height);
      ctx!.globalAlpha = alpha;
      // A single travelling energy front; no full-screen strobe or flashing.
      const y = -90 + (height + 200) * t;
      const wash = ctx!.createLinearGradient(0, y - 120, 0, y + 10);
      wash.addColorStop(0, 'rgba(229, 201, 135, 0)'); wash.addColorStop(.9, 'rgba(229, 201, 135, 0.14)'); wash.addColorStop(1, 'rgba(95, 208, 138, 0)');
      ctx!.fillStyle = wash; ctx!.fillRect(0, y - 120, width, 140);
      ctx!.shadowColor = '#e5c987'; ctx!.shadowBlur = 12;
      ctx!.strokeStyle = '#e5c987'; ctx!.lineWidth = 1.6;
      ctx!.beginPath(); ctx!.moveTo(0, y); ctx!.lineTo(width, y); ctx!.stroke();
      const cx = width * .43, cy = height * .44, radius = 54 + Math.sin(t * Math.PI) * 38;
      for (let ring = 0; ring < 3; ring++) {
        ctx!.beginPath(); ctx!.ellipse(cx, cy, radius + ring * 16, (radius + ring * 16) * .38, -.4 + ring * .42, t * 7 + ring, t * 7 + ring + Math.PI * 1.55);
        ctx!.strokeStyle = ['rgba(229, 201, 135, 0.6)', 'rgba(95, 208, 138, 0.5)', 'rgba(138, 128, 95, 0.4)'][ring]; ctx!.lineWidth = 1.3; ctx!.stroke();
      }
      for (let i = 0; i < 26; i++) {
        const angle = i * 2.399 + t * 8, r = radius + (i % 3) * 16;
        const x = cx + Math.cos(angle) * r, py = cy + Math.sin(angle) * r * .57;
        ctx!.beginPath(); ctx!.arc(x, py, i % 5 === 0 ? 2.4 : 1.3, 0, Math.PI * 2);
        ctx!.fillStyle = i % 2 === 0 ? '#e5c987' : '#5fd08a'; ctx!.fill();
      }
      // Bolt at the centre of the particle field.
      ctx!.beginPath(); ctx!.moveTo(cx + 7, cy - 28); ctx!.lineTo(cx - 17, cy + 5);
      ctx!.lineTo(cx - 1, cy + 5); ctx!.lineTo(cx - 7, cy + 30);
      ctx!.lineTo(cx + 20, cy - 7); ctx!.lineTo(cx + 3, cy - 7); ctx!.closePath();
      ctx!.fillStyle = '#d8c292'; ctx!.fill(); ctx!.shadowBlur = 0;
      frame = requestAnimationFrame(draw);
    }
    frame = requestAnimationFrame(draw);
  });
}

export async function showPageScanEffect(tabId: number): Promise<void> {
  // Visuals are best effort; failure cannot block the actual scan.
  try { await chrome.scripting.executeScript({ target: { tabId }, func: paintScanPrelude }); } catch { /* restricted or navigated */ }
}
