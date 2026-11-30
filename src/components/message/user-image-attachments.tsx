"use client"

import { useState } from "react"
import Image from "next/image"
import { Download } from "lucide-react"
import { useTranslations } from "next-intl"
import type { UserImageDisplay } from "@/lib/adapters/ai-elements-adapter"
import { ImagePreviewDialog } from "@/components/ui/image-preview-dialog"
import { ImageActions, useImageActions } from "./image-actions"
import {
  ConversationImagePlaceholder,
  useLazyConversationImage,
} from "./lazy-conversation-image"
import { HOVER_NONE_REVEAL } from "@/lib/touch-target"

interface UserImageAttachmentsProps {
  images: UserImageDisplay[]
  className?: string
}

export function UserImageAttachments({
  images,
  className,
}: UserImageAttachmentsProps) {
  const t = useTranslations("Folder.chat.messageList")
  // 放大的那张：存的是已经带数据的图（按需加载的点开前先取回来，#1815）。
  const [previewImage, setPreviewImage] = useState<UserImageDisplay | null>(
    null
  )
  const { canCopy, copy, download } = useImageActions()

  if (images.length === 0) return null

  return (
    <div className={className}>
      <div className="flex flex-wrap gap-1.5">
        {images.map((image, index) => (
          <UserImageThumb
            key={`${image.uri ?? image.name}-${index}`}
            image={image}
            onOpen={setPreviewImage}
            onDownload={(img) => void download(img)}
          />
        ))}
      </div>
      <ImagePreviewDialog
        src={
          previewImage
            ? `data:${previewImage.mime_type};base64,${previewImage.data}`
            : ""
        }
        alt={previewImage?.name ?? ""}
        open={previewImage !== null}
        onOpenChange={(open) => {
          if (!open) setPreviewImage(null)
        }}
        onDownload={
          previewImage ? () => void download(previewImage) : undefined
        }
        downloadLabel={t("downloadImage")}
        onCopy={
          previewImage && canCopy ? () => void copy(previewImage) : undefined
        }
        copyLabel={t("copyImage")}
        renderImage={
          previewImage
            ? (image) => (
                <ImageActions image={previewImage}>{image}</ImageActions>
              )
            : undefined
        }
      />
    </div>
  )
}

/**
 * 一张缩略图。只带编号的图（#1815）先画占位框，滚到眼前再取；点开放大时
 * 还没取回来的先取。
 */
function UserImageThumb({
  image,
  onOpen,
  onDownload,
}: {
  image: UserImageDisplay
  onOpen: (image: UserImageDisplay) => void
  onDownload: (image: UserImageDisplay) => void
}) {
  const t = useTranslations("Folder.chat.messageList")
  const { observe, resolved, state, retry, ensure } =
    useLazyConversationImage(image)

  const open = () => {
    if (resolved) {
      onOpen(resolved)
      return
    }
    ensure().then(onOpen, () => undefined)
  }

  return (
    <ImageActions
      image={resolved ?? image}
      className="group relative overflow-hidden rounded-md border border-border/70 bg-muted/30"
    >
      {resolved ? (
        <button
          type="button"
          onClick={open}
          className="block cursor-pointer transition-opacity hover:opacity-80"
        >
          <Image
            src={`data:${resolved.mime_type};base64,${resolved.data}`}
            alt={resolved.name}
            width={56}
            height={56}
            unoptimized
            className="h-14 w-14 object-cover"
          />
        </button>
      ) : (
        <div
          ref={observe}
          onClick={state === "error" ? undefined : open}
          className={state === "error" ? undefined : "cursor-pointer"}
        >
          <ConversationImagePlaceholder
            image={image}
            state={state}
            onRetry={retry}
            compact
            className="rounded-none border-0"
          />
        </div>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          onDownload(resolved ?? image)
        }}
        className={`absolute right-0.5 top-0.5 rounded-full bg-background/80 p-0.5 text-foreground/80 opacity-0 shadow-sm transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100 ${HOVER_NONE_REVEAL}`}
        aria-label={t("downloadImage")}
        title={t("downloadImage")}
      >
        <Download className="h-3 w-3" />
      </button>
    </ImageActions>
  )
}
