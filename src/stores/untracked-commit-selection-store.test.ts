import { beforeEach, describe, expect, it } from "vitest"

import {
  clearUntrackedCommitSelection,
  EMPTY_UNTRACKED_COMMIT_SELECTION,
  resetUntrackedCommitSelectionStore,
  selectUntrackedCommitSelection,
  updateUntrackedCommitSelection,
  useUntrackedCommitSelectionStore,
} from "./untracked-commit-selection-store"

const read = (folderId: number | null) =>
  selectUntrackedCommitSelection(
    useUntrackedCommitSelectionStore.getState(),
    folderId
  )

describe("untracked commit selection store", () => {
  beforeEach(() => resetUntrackedCommitSelectionStore())

  it("gives the same empty selection for a folder never picked in", () => {
    expect(read(1)).toBe(EMPTY_UNTRACKED_COMMIT_SELECTION)
    expect(read(null)).toBe(EMPTY_UNTRACKED_COMMIT_SELECTION)
  })

  it("keeps each folder's picks apart", () => {
    updateUntrackedCommitSelection(1, () => ({
      included: ["a.ts"],
      excluded: new Set(["b.ts"]),
    }))
    updateUntrackedCommitSelection(2, () => ({
      included: ["c.ts"],
      excluded: new Set(),
    }))
    expect(read(1).included).toEqual(["a.ts"])
    expect([...read(1).excluded]).toEqual(["b.ts"])
    expect(read(2).included).toEqual(["c.ts"])
  })

  it("passes the current picks to the update", () => {
    updateUntrackedCommitSelection(1, () => ({
      included: ["a.ts"],
      excluded: new Set(["b.ts"]),
    }))
    updateUntrackedCommitSelection(1, (prev) => ({
      included: [],
      excluded: new Set([...prev.excluded, ...prev.included]),
    }))
    expect(read(1).included).toEqual([])
    expect([...read(1).excluded].sort()).toEqual(["a.ts", "b.ts"])
  })

  it("clears one folder after its commit, leaving the others", () => {
    updateUntrackedCommitSelection(1, () => ({
      included: ["a.ts"],
      excluded: new Set(),
    }))
    updateUntrackedCommitSelection(2, () => ({
      included: ["c.ts"],
      excluded: new Set(),
    }))
    clearUntrackedCommitSelection(1)
    expect(read(1)).toBe(EMPTY_UNTRACKED_COMMIT_SELECTION)
    expect(read(2).included).toEqual(["c.ts"])
  })
})
