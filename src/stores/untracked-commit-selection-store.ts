import { create } from "zustand"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"

/**
 * 「变更」页提交框下面勾选的未跟踪文件，按文件夹记（#3272）。
 *
 * 原来记在面板组件自己的 state 里：辅助面板一收起组件就卸载，再打开时勾选
 * 没了，提示又变回「另有 N 个新文件不会提交」。放到这里，面板收起再打开、
 * 切到别的文件夹再切回来，勾选都还在；提交成功后由面板清掉这个文件夹的那份。
 */
export interface UntrackedCommitSelection {
  /** 勾上的：回车时随提交信息一起提交。 */
  included: readonly string[]
  /** 没勾的：下次再问时默认不勾。 */
  excluded: ReadonlySet<string>
}

export const EMPTY_UNTRACKED_COMMIT_SELECTION: UntrackedCommitSelection = {
  included: [],
  excluded: new Set(),
}

interface UntrackedCommitSelectionState {
  byFolder: ReadonlyMap<number, UntrackedCommitSelection>
}

export const useUntrackedCommitSelectionStore =
  create<UntrackedCommitSelectionState>(() => ({ byFolder: new Map() }))

/** 读一个文件夹的勾选；没记过的给同一个空对象，selector 不会每次换引用。 */
export function selectUntrackedCommitSelection(
  state: UntrackedCommitSelectionState,
  folderId: number | null | undefined
): UntrackedCommitSelection {
  if (folderId == null) return EMPTY_UNTRACKED_COMMIT_SELECTION
  return state.byFolder.get(folderId) ?? EMPTY_UNTRACKED_COMMIT_SELECTION
}

/** 改一个文件夹的勾选：`update` 拿到当前的一份，返回新的一份。 */
export function updateUntrackedCommitSelection(
  folderId: number,
  update: (prev: UntrackedCommitSelection) => UntrackedCommitSelection
): void {
  useUntrackedCommitSelectionStore.setState((state) => {
    const prev =
      state.byFolder.get(folderId) ?? EMPTY_UNTRACKED_COMMIT_SELECTION
    const next = update(prev)
    const byFolder = new Map(state.byFolder)
    if (next.included.length === 0 && next.excluded.size === 0) {
      byFolder.delete(folderId)
    } else {
      byFolder.set(folderId, next)
    }
    return { byFolder }
  })
}

/** 清掉一个文件夹的勾选（提交成功后：下一次提交重新问）。 */
export function clearUntrackedCommitSelection(folderId: number): void {
  if (!useUntrackedCommitSelectionStore.getState().byFolder.has(folderId)) {
    return
  }
  useUntrackedCommitSelectionStore.setState((state) => {
    const byFolder = new Map(state.byFolder)
    byFolder.delete(folderId)
    return { byFolder }
  })
}

export function resetUntrackedCommitSelectionStore(): void {
  useUntrackedCommitSelectionStore.setState({ byFolder: new Map() })
}

registerBackendScopedStoreReset(resetUntrackedCommitSelectionStore)
