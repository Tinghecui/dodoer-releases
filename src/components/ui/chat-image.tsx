"use client"

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react"
import { calculateChatImageSize } from "@/lib/chat-image-size"
import { cn } from "@/lib/utils"

/** The full-width span measures available space, never the image's own width. */
export function ChatImage({
  src,
  className,
  style,
  onLoad,
  ...props
}: ComponentProps<"img">) {
  const container = useRef<HTMLSpanElement>(null)
  const [available, setAvailable] = useState({
    width: 0,
    columnWidth: 0,
    height: 0,
  })
  const [natural, setNatural] = useState<{
    src: typeof src
    width: number
    height: number
  } | null>(null)
  const attachContainer = useCallback(
    (node: HTMLSpanElement | null) => {
      container.current = node
      // Cached images can finish before React attaches the load handler.
      const image = node?.querySelector("img")
      if (image?.complete && image.naturalWidth > 0) {
        setNatural({
          src,
          width: image.naturalWidth,
          height: image.naturalHeight,
        })
      }
    },
    [src]
  )

  useLayoutEffect(() => {
    const node = container.current
    if (!node) return
    const column = node.closest<HTMLElement>("[data-chat-image-column]") ?? node
    const measure = () => {
      const width = node.getBoundingClientRect().width
      const columnStyle = getComputedStyle(column)
      const columnWidth =
        column.getBoundingClientRect().width -
        (parseFloat(columnStyle.paddingLeft) || 0) -
        (parseFloat(columnStyle.paddingRight) || 0)
      const height = window.innerHeight
      setAvailable((previous) =>
        previous.width === width &&
        previous.columnWidth === columnWidth &&
        previous.height === height
          ? previous
          : { width, columnWidth, height }
      )
    }
    measure()
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure)
    observer?.observe(node)
    if (column !== node) observer?.observe(column)
    window.addEventListener("resize", measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", measure)
    }
  }, [])

  const current = natural?.src === src ? natural : null
  const size = calculateChatImageSize({
    naturalWidth: current?.width ?? Number(props.width),
    naturalHeight: current?.height ?? Number(props.height),
    containerWidth: available.columnWidth,
    viewportHeight: available.height,
  })
  const ratio = current
    ? `${current.width} / ${current.height}`
    : Number(props.width) > 0 && Number(props.height) > 0
      ? `${props.width} / ${props.height}`
      : "1 / 1"

  return (
    <span
      ref={attachContainer}
      className="inline-block w-full min-w-0 max-w-full align-middle"
    >
      {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text */}
      <img
        {...props}
        src={src}
        className={cn("block object-contain", className)}
        style={{
          ...style,
          // A tool card or Markdown list can be inset within the column.
          width: size ? Math.min(size.width, available.width) : "100%",
          maxWidth: "100%",
          height: "auto",
          maxHeight: "none",
          aspectRatio: ratio,
        }}
        onLoad={(event) => {
          const image = event.currentTarget
          setNatural({
            src,
            width: image.naturalWidth,
            height: image.naturalHeight,
          })
          onLoad?.(event)
        }}
      />
    </span>
  )
}
