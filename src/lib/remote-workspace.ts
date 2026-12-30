import { getShellTransport, isDesktop } from "@/lib/transport"
import type {
  RemoteWorkspaceConnection,
  RemoteWorkspaceConnectionInput,
} from "@/lib/types"

export async function listRemoteWorkspaceConnections(): Promise<
  RemoteWorkspaceConnection[]
> {
  return getShellTransport().call("list_remote_workspace_connections")
}

export async function getRemoteWorkspaceConnection(
  id: number
): Promise<RemoteWorkspaceConnection> {
  return getShellTransport().call("get_remote_workspace_connection", { id })
}

export async function testRemoteWorkspaceConnection(
  input: RemoteWorkspaceConnectionInput
): Promise<void> {
  return getShellTransport().call("test_remote_workspace_connection", { input })
}

export async function createRemoteWorkspaceConnection(
  input: RemoteWorkspaceConnectionInput
): Promise<RemoteWorkspaceConnection> {
  return getShellTransport().call("create_remote_workspace_connection", {
    input,
  })
}

export async function updateRemoteWorkspaceConnection(
  id: number,
  input: RemoteWorkspaceConnectionInput
): Promise<RemoteWorkspaceConnection> {
  return getShellTransport().call("update_remote_workspace_connection", {
    id,
    input,
  })
}

export async function deleteRemoteWorkspaceConnection(
  id: number
): Promise<void> {
  return getShellTransport().call("delete_remote_workspace_connection", { id })
}

export async function reorderRemoteWorkspaceConnections(
  ids: number[]
): Promise<void> {
  return getShellTransport().call("reorder_remote_workspace_connections", {
    ids,
  })
}

export async function openRemoteWorkspace(id: number): Promise<void> {
  return getShellTransport().call("open_remote_workspace", { id })
}

export async function openLocalWorkspace(): Promise<void> {
  return getShellTransport().call("open_local_workspace")
}

/** 后端在门户「在桌面版打开」换到新令牌后发的事件，载荷是连接 id */
export const REMOTE_CONNECTION_TOKEN_UPDATED_EVENT =
  "remote-connection://token-updated"

/**
 * 订阅「这个连接的令牌刚换过」。走 Tauri 本机事件而不是 getTransport()：
 * 远端窗口的 transport 指向远端，读不到钥匙串时又根本没配。网页版没有这件事。
 */
export async function listenRemoteConnectionTokenUpdated(
  handler: (connectionId: number) => void
): Promise<() => void> {
  if (!isDesktop()) return () => {}
  const { listen } = await import("@tauri-apps/api/event")
  return listen<number>(REMOTE_CONNECTION_TOKEN_UPDATED_EVENT, (event) =>
    handler(event.payload)
  )
}

/**
 * #3448：连接在「管理服务器」里存好后，后端发给这个连接开着的远端窗口的事件。
 * `moved` = 地址、令牌或请求头改了（事件连接已经由代理换到新地址）。
 * 后端 `commands/remote_workspace.rs` 用同一个名字。
 */
export const REMOTE_CONNECTION_CHANGED_EVENT = "remote-connection://changed"

export interface RemoteConnectionChange {
  id: number
  moved: boolean
}

/** 订阅「这个连接刚在管理服务器里改过」。和令牌更新一样走 Tauri 本机事件。 */
export async function listenRemoteConnectionChanged(
  handler: (change: RemoteConnectionChange) => void
): Promise<() => void> {
  if (!isDesktop()) return () => {}
  const { listen } = await import("@tauri-apps/api/event")
  return listen<RemoteConnectionChange>(
    REMOTE_CONNECTION_CHANGED_EVENT,
    (event) => handler(event.payload)
  )
}
