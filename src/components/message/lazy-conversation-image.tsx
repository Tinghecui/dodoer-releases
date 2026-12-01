"use client"

import { useEffect, useState } from "react"
import { AlertCircle, ImageIcon, RotateCw } from "lucide-react"
import { useTranslations } from "next-intl"
import type { UserImageDisplay } from "@/lib/adapters/ai-elements-adapter"
import {
  loadConversationImage,
  peekConversationImage,
  resolveImageData,
  subscribeConversationImages,
} from "@/lib/conversation-image-cache"
import { formatImageSize, isImageRef } from "@/lib/image-ref"
import { cn } from "@/lib/utils"

/**
 * 会话图片按需加载（#1815）：只有编号的图先画占位框，进入（或接近）可视区域
 * 再按编号取。带数据的图（老服务器内联的、小图、刚发的、实时推送的）原样
 * 显示，不发请求。
 */

export type LazyImageState = "ready" | "pending" | "loading" | "error"

/** 上下各留一屏余量：快滚到时就开始取，滚到时多半已经取回来了。 */
const VIEWPORT_MARGIN = "100% 0px 100% 0px"

interface Loaded {
  key: string
  data: string | null
  mime_type: string | null
}

function refKeyOf(image: UserImageDisplay | null): string | null {
  if (!image || !isImageRef(image) || image.conversation_id == null) return null
  return `${image.conversation_id}:${image.image_id}`
}

/** 发请求取一张图，结果记到组件的状态里（失败不自动再取，等用户点重试）。 */
function fetchInto(
  key: string,
  conversationId: number,
  imageId: string,
  setLoaded: (loaded: Loaded) => void,
  setLoadingKey: (update: (key: string | null) => string | null) => void
): void {
  setLoadingKey(() => key)
  const done = () => setLoadingKey((k) => (k === key ? null : k))
  loadConversationImage(conversationId, imageId).then(
    (img) => {
      setLoaded({ key, data: img.data, mime_type: img.mime_type })
      done()
    },
    () => {
      setLoaded({ key, data: null, mime_type: null })
      done()
    }
  )
}

export function useLazyConversationImage(image: UserImageDisplay | null): {
  /** 挂到占位框上（回调 ref），用来判断有没有进入可视区域。 */
  observe: (node: Element | null) => void
  /** 带数据、能直接画的图；还没取回来是 null。 */
  resolved: UserImageDisplay | null
  state: LazyImageState
  retry: () => void
  /** 复制、下载、放大用：还没取回来的先取。 */
  ensure: () => Promise<UserImageDisplay>
} {
  const refKey = refKeyOf(image)
  const conversationId = image?.conversation_id ?? null
  const imageId = image?.image_id ?? null
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const [node, setNode] = useState<Element | null>(null)
  // 别处（下载、复制、放大、另一格同一张图）把这张图取回来时重新渲染：
  // 渲染时查缓存，有了就直接画成图，不再停在失败格（#1953）。
  const [, setCacheVersion] = useState(0)
  useEffect(() => {
    if (!refKey) return
    return subscribeConversationImages((key) => {
      if (key === refKey) setCacheVersion((v) => v + 1)
    })
  }, [refKey])

  const cached =
    refKey && conversationId != null && imageId
      ? peekConversationImage(conversationId, imageId)
      : null
  const current = loaded?.key === refKey ? loaded : null

  let resolved: UserImageDisplay | null = null
  let state: LazyImageState = "ready"
  if (!image) {
    resolved = null
  } else if (!refKey) {
    // 带着数据（或者没法取、交给调用方按老样子处理）。
    resolved = image.data ? image : null
    state = image.data ? "ready" : "error"
  } else if (cached) {
    resolved = { ...image, data: cached.data, mime_type: cached.mime_type }
  } else if (current?.data) {
    resolved = {
      ...image,
      data: current.data,
      mime_type: current.mime_type ?? image.mime_type,
    }
  } else if (current && current.data === null) {
    state = "error"
  } else {
    state = loadingKey === refKey ? "loading" : "pending"
  }

  // 还没取过的：进入（或接近）可视区域就取。取过、正在取、失败了的不再观察。
  const needsObserve = state === "pending" && node !== null
  useEffect(() => {
    if (!needsObserve || !node || !refKey) return
    if (conversationId == null || !imageId) return
    const go = () =>
      fetchInto(refKey, conversationId, imageId, setLoaded, setLoadingKey)
    if (typeof IntersectionObserver === "undefined") {
      // 没有 IntersectionObserver 的环境：直接取。
      let cancelled = false
      void Promise.resolve().then(() => {
        if (!cancelled) go()
      })
      return () => {
        cancelled = true
      }
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect()
          go()
        }
      },
      { rootMargin: VIEWPORT_MARGIN }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [needsObserve, node, refKey, conversationId, imageId])

  const retry = () => {
    if (!refKey || conversationId == null || !imageId) return
    setLoaded(null)
    fetchInto(refKey, conversationId, imageId, setLoaded, setLoadingKey)
  }

  const ensure = async (): Promise<UserImageDisplay> => {
    if (!image) throw new Error("no image")
    try {
      const img = await resolveImageData(image)
      if (refKey)
        setLoaded({ key: refKey, data: img.data, mime_type: img.mime_type })
      return { ...image, data: img.data, mime_type: img.mime_type }
    } catch (err) {
      if (refKey) setLoaded({ key: refKey, data: null, mime_type: null })
      throw err
    }
  }

  return { observe: setNode, resolved, state, retry, ensure }
}

/**
 * 还没取回来的图的位置：灰框写「图片 · 大小」；取失败了写「图片加载失败」，
 * 带重试按钮。`compact` 是用户消息上 56px 的小缩略图。
 */
export function ConversationImagePlaceholder({
  image,
  state,
  onRetry,
  compact = false,
  className,
}: {
  image: UserImageDisplay
  state: LazyImageState
  onRetry: () => void
  compact?: boolean
  className?: string
}) {
  const t = useTranslations("Folder.chat.messageList")
  const sizeLabel =
    image.byte_len != null
      ? t("imagePlaceholder", { size: formatImageSize(image.byte_len) })
      : t("imagePlaceholderNoSize")

  if (state === "error") {
    return (
      <div
        data-image-placeholder="error"
        className={cn(
          "flex shrink-0 flex-col items-center justify-center gap-1 rounded-md border border-dashed border-destructive/40 bg-destructive/5 text-center text-destructive",
          compact
            ? "h-14 w-14 p-0.5 text-[9px] leading-tight"
            : "h-40 w-64 max-w-full p-2 text-xs",
          className
        )}
        role="alert"
        title={t("imageLoadFailed")}
      >
        {compact ? null : <AlertCircle className="h-5 w-5 opacity-80" />}
        {/* 56px 的小格子放不下这行字：只给读屏用，看的人靠悬停提示 */}
        <span className={compact ? "sr-only" : undefined}>
          {t("imageLoadFailed")}
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onRetry()
          }}
          className="inline-flex items-center gap-1 rounded px-1 text-foreground/80 underline-offset-2 hover:underline"
          aria-label={t("imageLoadRetry")}
          title={t("imageLoadRetry")}
        >
          <RotateCw className={compact ? "h-2.5 w-2.5" : "h-3 w-3"} />
          {compact ? null : t("imageLoadRetry")}
        </button>
      </div>
    )
  }

  return (
    <div
      data-image-placeholder={state}
      className={cn(
        "flex shrink-0 flex-col items-center justify-center gap-1 rounded-md bg-muted/50 text-center text-muted-foreground",
        state === "loading" && "animate-pulse",
        compact
          ? "h-14 w-14 p-0.5 text-[9px] leading-tight"
          : "h-40 w-64 max-w-full p-2 text-xs",
        className
      )}
      role="status"
      title={sizeLabel}
    >
      {compact ? null : <ImageIcon className="h-5 w-5 opacity-60" />}
      <span className={compact ? "line-clamp-3 break-all" : undefined}>
        {sizeLabel}
      </span>
    </div>
  )
}
