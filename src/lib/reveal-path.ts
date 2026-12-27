import { openFolder } from "@/lib/api"
import { revealItemInDir } from "@/lib/platform"
import { getActiveRemoteConnectionId, isDesktop } from "@/lib/transport"

/**
 * 看一个目录：桌面版在系统的文件管理器里（opener 插件不让 openPath 打开隐藏的
 * `~/.codeg`，所以用 revealItemInDir），网页版和远程的当文件夹打开。
 */
export async function revealPath(path: string): Promise<void> {
  if (isDesktop() && getActiveRemoteConnectionId() === null) {
    await revealItemInDir(path)
  } else {
    await openFolder(path)
  }
}
