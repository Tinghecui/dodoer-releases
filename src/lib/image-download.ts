import { isDesktop } from "@/lib/platform"

/**
 * Save an inline base64 image to user-chosen disk location.
 *
 * Desktop (Tauri): pops the system "Save As" dialog, then writes the
 * decoded bytes to the chosen path via the `save_binary_file` command.
 * Web (browser): triggers a Blob download via an `<a download>` link;
 * the browser uses its own download manager / location.
 *
 * Returns true if a file was written, false if the user cancelled the
 * dialog (desktop only). Throws on actual write failure so the caller
 * can surface an error toast.
 */
export async function downloadImage(opts: {
  data: string
  mime_type: string
  suggestedName: string
}): Promise<boolean> {
  const { data, mime_type, suggestedName } = opts

  if (isDesktop()) {
    const { save } = await import("@tauri-apps/plugin-dialog")
    const { invoke } = await import("@tauri-apps/api/core")

    // 过滤器必须包含默认名自己的扩展名并排第一：macOS 保存框发现扩展名
    // 不在允许列表里会自动再补一个（image.jpeg 存成 image.jpeg.jpg）
    const mimeExt = extensionForMime(mime_type)
    const nameExt = extensionOfName(suggestedName)
    const defaultPath = nameExt ? suggestedName : `${suggestedName}.${mimeExt}`
    const extensions = withJpegAliases([nameExt ?? mimeExt, mimeExt])
    const path = await save({
      defaultPath,
      filters: [{ name: "Image", extensions }],
    })
    if (!path) return false

    await invoke("save_binary_file", { path, dataBase64: data })
    return true
  }

  const bytes = base64ToUint8Array(data)
  const blob = new Blob([bytes as BlobPart], { type: mime_type })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = suggestedName
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
  return true
}

function extensionForMime(mime: string): string {
  const sub = mime.split("/")[1]?.split("+")[0]?.toLowerCase()
  if (!sub) return "png"
  if (sub === "jpeg") return "jpg"
  return sub
}

/** 文件名末尾像扩展名的部分（字母开头、最多 5 位），没有返回 null */
function extensionOfName(name: string): string | null {
  const match = /\.([a-z][a-z0-9]{0,4})$/i.exec(name)
  return match ? match[1] : null
}

/** 去重；jpeg 和 jpg 是同一种格式，有一个就把另一个也加上 */
function withJpegAliases(exts: string[]): string[] {
  const out: string[] = []
  for (const ext of exts) {
    const variants = /^jpe?g$/i.test(ext)
      ? [ext, ext.toLowerCase() === "jpeg" ? "jpg" : "jpeg"]
      : [ext]
    for (const v of variants) if (!out.includes(v)) out.push(v)
  }
  return out
}

function base64ToUint8Array(b64: string): Uint8Array {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}
