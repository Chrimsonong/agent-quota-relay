const GAP = 8;

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Places the popover next to the tray icon, on the side of the screen where
 * the taskbar lives, then keeps it inside the display work area.
 *
 * `tray` is the tray icon bounds in DIP; when Windows hides the icon in the
 * overflow flyout, `tray` is empty and `point` (the cursor) is used instead.
 */
export function computePopoverBounds({ tray, point, display, size, gap = GAP }) {
  const work = display.workArea;
  const width = Math.min(size.width, work.width);
  const height = Math.min(size.height, work.height);
  const hasTray = Boolean(tray && tray.width > 0 && tray.height > 0);

  if (!hasTray) {
    const anchor = point || { x: work.x + work.width - width, y: work.y + work.height };
    const x = clamp(Math.round(anchor.x - width / 2), work.x, work.x + work.width - width);
    const y = clamp(Math.round(anchor.y - height - gap), work.y, work.y + work.height - height);
    return { x, y, width, height };
  }

  const trayCenterX = tray.x + tray.width / 2;
  const trayCenterY = tray.y + tray.height / 2;
  const distances = {
    top: Math.abs(tray.y - work.y),
    bottom: Math.abs(work.y + work.height - (tray.y + tray.height)),
    left: Math.abs(tray.x - work.x),
    right: Math.abs(work.x + work.width - (tray.x + tray.width)),
  };
  const side = Object.keys(distances).reduce((best, key) => (distances[key] < distances[best] ? key : best), 'bottom');

  let x = trayCenterX - width / 2;
  let y = trayCenterY - height / 2;
  if (side === 'bottom') y = tray.y - height - gap;
  if (side === 'top') y = tray.y + tray.height + gap;
  if (side === 'left') x = tray.x + tray.width + gap;
  if (side === 'right') x = tray.x - width - gap;

  return {
    x: clamp(Math.round(x), work.x, work.x + work.width - width),
    y: clamp(Math.round(y), work.y, work.y + work.height - height),
    width,
    height,
  };
}

/**
 * True when a panel of `size` placed at x/y would sit fully inside one of the
 * displays' work areas. Used to decide whether a remembered position is still
 * on screen after a monitor was unplugged or the resolution changed.
 */
export function positionFits({ x, y, size, displays }) {
  return displays.some(({ workArea }) =>
    x >= workArea.x &&
    y >= workArea.y &&
    x + size.width <= workArea.x + workArea.width &&
    y + size.height <= workArea.y + workArea.height
  );
}
