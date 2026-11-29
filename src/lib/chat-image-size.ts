export interface ChatImageSizeInput {
  naturalWidth: number
  naturalHeight: number
  containerWidth: number
  viewportHeight: number
}

/** Size in CSS pixels. Tall screenshots trade the height cap for readability. */
export function calculateChatImageSize({
  naturalWidth,
  naturalHeight,
  containerWidth,
  viewportHeight,
}: ChatImageSizeInput): { width: number; height: number } | null {
  if (
    ![naturalWidth, naturalHeight, containerWidth, viewportHeight].every(
      (value) => Number.isFinite(value) && value > 0
    )
  ) {
    return null
  }
  const ratio = naturalHeight / naturalWidth
  const maxWidth = Math.min(containerWidth, naturalWidth * 2)
  const minWidth = Math.min(containerWidth * 0.6, naturalWidth)
  const width =
    ratio > 3
      ? Math.min(containerWidth, naturalWidth)
      : Math.min(maxWidth, Math.max(minWidth, (viewportHeight * 0.7) / ratio))
  return { width, height: width * ratio }
}
