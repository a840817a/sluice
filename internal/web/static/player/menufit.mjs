// Where a popup menu must move to stay on screen, pure. The menu opens above
// its button with its bottom edge and right edge fixed by the CSS; `rect` is
// the menu's box as it lays out unadjusted, `viewport` is { width, height },
// and `margin` is the gap every edge keeps from the screen's.
//   maxHeight: the height that keeps the top edge inside (the menu then
//              scrolls inside itself), or null when it fits;
//   shiftX:    how far right the menu moves, negative for left, 0 when it fits.
// A menu wider than the screen keeps its left edge in sight.
export function fitInViewport(rect, viewport, margin) {
  const maxHeight = rect.top < margin ? Math.max(0, rect.bottom - margin) : null;
  let shiftX = 0;
  if (rect.right > viewport.width - margin) shiftX = viewport.width - margin - rect.right;
  if (rect.left + shiftX < margin) shiftX = margin - rect.left;
  return { maxHeight, shiftX };
}
