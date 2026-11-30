"use client"

import { memo, useState } from "react"
import { AlertCircle, Download, ImagePlus } from "lucide-react"
import { useTranslations } from "next-intl"
import type { UserImageDisplay } from "@/lib/adapters/ai-elements-adapter"
import type { ToolCallStatus } from "@/lib/types"
import { ImagePreviewDialog } from "@/components/ui/image-preview-dialog"
import { ChatImage } from "@/components/ui/chat-image"
import { ImageActions, useImageActions } from "./image-actions"
import {
  ConversationImagePlaceholder,
  useLazyConversationImage,
} from "./lazy-conversation-image"
import { cn } from "@/lib/utils"
import { HOVER_NONE_REVEAL } from "@/lib/touch-target"

interface GeneratedImagesBlockProps {
  /**
   * Card heading. Codex image generation leaves this unset so the
   * translated "Image generation" copy is used. A Read, screenshot, or
   * fetched page passes the tool/page name instead.
   */
  label?: string | null
  /**
   * codex's revised prompt — what the model rewrote the user's request
   * into before passing to the image API. `null` when codex didn't echo
   * one back (e.g. failed generations) or it hasn't streamed in yet.
   */
  revisedPrompt: string | null
  /**
   * `null` while the agent has emitted the ToolCall but the image hasn't
   * arrived. The component renders an image-shaped skeleton placeholder
   * for this case so the user sees acknowledgement of work in progress
   * before the (often multi-second) image bytes land.
   *
   * NB: with codex-rs versions that don't emit `image_generation_begin`
   * events (≤ 0.122.0 at time of writing), there is no in-flight window
   * — `image` arrives populated on the very first tool_call event. The
   * placeholder branch is reached only when codex-rs upgrades to a
   * version that emits begin events.
   */
  image: UserImageDisplay | null
  /**
   * Live tool-call status. When `image` is null and `status === "failed"`,
   * the renderer shows a failure slot instead of a perpetual skeleton.
   * `null` (Rust-emitted JSONL replay blocks) is treated as success — by
   * definition such blocks always carry a present `image`.
   */
  status?: ToolCallStatus | null
  className?: string
}

/**
 * Renders one codex-acp v0.14+ image-generation `ContentBlock` as a
 * labeled, in-position card showing the optional revised prompt and a
 * single generated image.
 *
 * The optional prompt sits above the image, leaving the card's full content
 * width available for the shared chat-image sizing rule.
 *
 * Download is platform-aware:
 *   - desktop: native "Save As" via Tauri command
 *   - web: blob `<a download>`
 */
export const GeneratedImagesBlock = memo(function GeneratedImagesBlock({
  label,
  revisedPrompt,
  image,
  status,
  className,
}: GeneratedImagesBlockProps) {
  const t = useTranslations("Folder.chat.messageList")
  const [previewOpen, setPreviewOpen] = useState(false)
  // Treat `failed` (and the unusual `completed`-without-image case) as
  // failure so the user gets a clear error indicator instead of a
  // perpetual skeleton when codex reports the call ended without an image.
  const isFailed =
    image === null && (status === "failed" || status === "completed")

  const { canCopy, copy, download } = useImageActions()
  // 只带编号的图（#1815）先画占位框，滚到眼前再取；`shown` 是带数据能画的。
  const {
    observe,
    resolved: shown,
    state: lazyState,
    retry,
    ensure,
  } = useLazyConversationImage(image)
  const openPreview = () => {
    if (shown) {
      setPreviewOpen(true)
      return
    }
    ensure().then(
      () => setPreviewOpen(true),
      () => undefined
    )
  }

  const trimmedPrompt =
    typeof revisedPrompt === "string" ? revisedPrompt.trim() : ""

  // The heading is agent-authored now (a filename, a page slug, or a tool
  // title) instead of one short fixed string, so it is bounded to a single
  // ellipsized line and carries the full text as a tooltip.
  const heading = label?.trim() || t("imageGeneration")

  return (
    <div
      className={cn(
        "@container/genimg rounded-md border border-border/70 bg-muted/20 p-3",
        className
      )}
    >
      <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
        <ImagePlus className="h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="min-w-0 truncate" title={heading}>
          {heading}
        </span>
      </div>

      <div className="mt-2.5 flex min-w-0 flex-col gap-3">
        {trimmedPrompt.length > 0 ? (
          <div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
            {trimmedPrompt}
          </div>
        ) : null}

        {image ? (
          <ImageActions
            image={shown ?? image}
            className="group relative inline-block w-full min-w-0 max-w-full"
          >
            {shown ? (
              <button
                type="button"
                onClick={openPreview}
                className="block w-full max-w-full cursor-pointer text-start transition-opacity hover:opacity-80"
              >
                <ChatImage
                  src={`data:${shown.mime_type};base64,${shown.data}`}
                  alt={shown.name}
                  className="rounded-md bg-muted/30 ring-1 ring-inset ring-border/70"
                />
              </button>
            ) : (
              <div
                ref={observe}
                onClick={lazyState === "error" ? undefined : openPreview}
                className={lazyState === "error" ? undefined : "cursor-pointer"}
              >
                <ConversationImagePlaceholder
                  image={image}
                  state={lazyState}
                  onRetry={retry}
                />
              </div>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation()
                void download(shown ?? image)
              }}
              className={`absolute right-1 top-1 rounded-full bg-background/80 p-1 text-foreground/80 opacity-0 shadow-sm transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 ${HOVER_NONE_REVEAL}`}
              aria-label={t("downloadImage")}
              title={t("downloadImage")}
            >
              <Download className="h-3.5 w-3.5" />
            </button>
          </ImageActions>
        ) : isFailed ? (
          <div
            className="flex h-64 w-64 max-w-full shrink-0 items-center justify-center rounded-md border border-dashed border-destructive/40 bg-destructive/5 text-xs text-destructive"
            role="status"
            aria-live="polite"
          >
            <div className="flex flex-col items-center gap-1.5">
              <AlertCircle className="h-6 w-6 opacity-80" />
              <span>{t("imageGenerationFailed")}</span>
            </div>
          </div>
        ) : (
          <div
            className="flex h-64 w-64 max-w-full shrink-0 animate-pulse items-center justify-center rounded-md border border-dashed border-border/70 bg-muted/40 text-xs text-muted-foreground"
            role="status"
            aria-live="polite"
          >
            <div className="flex flex-col items-center gap-1.5">
              <ImagePlus className="h-6 w-6 opacity-60" />
              <span>{t("imageGenerationPending")}</span>
            </div>
          </div>
        )}
      </div>

      <ImagePreviewDialog
        src={shown ? `data:${shown.mime_type};base64,${shown.data}` : ""}
        alt={shown?.name ?? ""}
        open={previewOpen && shown !== null}
        onOpenChange={(open) => setPreviewOpen(open)}
        onDownload={shown ? () => void download(shown) : undefined}
        downloadLabel={t("downloadImage")}
        onCopy={shown && canCopy ? () => void copy(shown) : undefined}
        copyLabel={t("copyImage")}
        renderImage={
          shown
            ? (preview) => <ImageActions image={shown}>{preview}</ImageActions>
            : undefined
        }
      />
    </div>
  )
})
