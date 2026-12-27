import { create } from "zustand"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"

/**
 * 模型供应商改过几次、哪几个正在删。
 *
 * 加、改、删都可能在切走标签以后才落地：发起的那一页已经卸了，它自己那次重读
 * 落在空处；切回来的新页早就读完了，列表停在旧的。记在页面外面，挂着的页面看到
 * `changes` 变了就重读一次；正在删的那一行回来后仍然点不动，不会再删一遍。
 */
interface ModelProviderChangesState {
  changes: number
  deleting: ReadonlySet<number>
}

const INITIAL: ModelProviderChangesState = { changes: 0, deleting: new Set() }

export const useModelProviderChanges = create<ModelProviderChangesState>(
  () => INITIAL
)

/** 加、改、删成功以后调一次。 */
export function modelProvidersChanged(): void {
  useModelProviderChanges.setState((state) => ({ changes: state.changes + 1 }))
}

/** 删的这段时间里把这一行记成「正在删」，成败都会去掉。 */
export async function whileDeletingProvider<T>(
  id: number,
  run: () => Promise<T>
): Promise<T> {
  const mark = (on: boolean) =>
    useModelProviderChanges.setState((state) => {
      const deleting = new Set(state.deleting)
      if (on) deleting.add(id)
      else deleting.delete(id)
      return { deleting }
    })
  mark(true)
  try {
    return await run()
  } finally {
    mark(false)
  }
}

registerBackendScopedStoreReset(() => useModelProviderChanges.setState(INITIAL))
