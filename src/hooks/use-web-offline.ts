import { useSyncExternalStore } from "react"

import {
  getWebOfflineServerSnapshot,
  getWebOfflineSnapshot,
  subscribeWebConnection,
} from "@/lib/transport/web-connection-store"

/**
 * #2161：网页和服务器之间断了（正在重连）时是 true，连上了、桌面端是 false。
 * 离线时做不了的操作（新建会话、重新连接智能体、搜索……）用它置灰；
 * 来源只有网页的连接状态，见 `isWebOfflineState`。
 */
export function useWebOffline(): boolean {
  return useSyncExternalStore(
    subscribeWebConnection,
    getWebOfflineSnapshot,
    getWebOfflineServerSnapshot
  )
}
