type Position = { x: number; y: number; toLogical?: (scale: number) => { x: number; y: number } };

/**
 * CSS pixels of an OS drag event. Tauri labels the position "physical", but only Windows reports physical pixels: WebKit
 * on Linux and macOS already gives logical ones, which must not be divided by the scale again.
 */
export function dropPoint(position: Position): { x: number; y: number } {
  if (!/Windows/i.test(navigator.userAgent)) return { x: position.x, y: position.y };
  const dpr = window.devicePixelRatio || 1;
  return position.toLogical?.(dpr) ?? { x: position.x / dpr, y: position.y / dpr };
}
