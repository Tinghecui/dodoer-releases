// 存在浏览器里的东西按主机分开：一个工作台窗口可以连本机，也可以连远程主机，
// 各台的 ccr、模型列表互不相干。本机用原来的键，远程主机在后面接
// `:remote-<连接号>`，和模型菜单的缓存（lib/selectors-cache.ts）一个做法。

import { getActiveRemoteConnectionId } from "@/lib/transport"

export function hostScopedKey(key: string): string {
  const remoteId = getActiveRemoteConnectionId()
  return remoteId == null ? key : `${key}:remote-${remoteId}`
}
