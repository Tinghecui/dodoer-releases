export interface PanelSizeRange {
  minSize: number
  maxSize: number
}

export interface PanelSizeProps extends PanelSizeRange {
  defaultSize: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function toPercent(pixels: number, totalPixels: number): number {
  if (totalPixels <= 0) return 0
  return (pixels / totalPixels) * 100
}

export function resolvePanelSizeRange(
  minPixels: number,
  maxPixels: number,
  totalPixels: number
): PanelSizeRange {
  const safeTotal = totalPixels > 0 ? totalPixels : 1
  const minSize = clamp(toPercent(minPixels, safeTotal), 0, 100)
  const maxSize = clamp(toPercent(maxPixels, safeTotal), minSize, 100)
  return { minSize, maxSize }
}

/**
 * The size props for a side panel that collapses by pinning its range to 0.
 * react-resizable-panels warns in dev ("default size should not be greater
 * than max size") whenever `defaultSize` falls outside `[minSize, maxSize]`,
 * so it is clamped into whatever range is in force — 0 while closed. The
 * library only reads `defaultSize` for its very first layout (and these
 * panels are drawn from px styles and a layout set from px right after), so
 * clamping it changes nothing on screen.
 */
export function resolvePanelSizeProps(
  open: boolean,
  defaultSize: number,
  range: PanelSizeRange
): PanelSizeProps {
  const minSize = open ? range.minSize : 0
  const maxSize = open ? range.maxSize : 0
  return { defaultSize: clamp(defaultSize, minSize, maxSize), minSize, maxSize }
}
