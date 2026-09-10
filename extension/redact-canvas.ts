// Paint opaque rectangles over an image and return a PNG data URL. Shared by the local
// sanitized preview (display) and the planner-input chokepoint (planner-gate.ts). No network.
const MASK_MARGIN_PX = 10;

export interface Rect { x: number; y: number; width: number; height: number; }

/**
 * Decodes `screenshotDataUrl`, draws it, fills each rect (grown by a margin) solid black, and
 * returns the result as `data:image/png;base64,...`. Coordinates are in the image's own
 * pixels. Rejects if the image cannot be decoded or a 2D context is unavailable.
 */
export async function redactImage(screenshotDataUrl: string, rects: Rect[]): Promise<string> {
  const image = new Image();
  image.src = screenshotDataUrl;
  await image.decode();
  if (!image.naturalWidth || !image.naturalHeight) throw new Error('image has no dimensions');

  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d context');
  ctx.drawImage(image, 0, 0);

  ctx.fillStyle = '#000000';
  for (const r of rects) {
    ctx.fillRect(
      r.x - MASK_MARGIN_PX, r.y - MASK_MARGIN_PX,
      r.width + MASK_MARGIN_PX * 2, r.height + MASK_MARGIN_PX * 2,
    );
  }
  return canvas.toDataURL('image/png');
}
