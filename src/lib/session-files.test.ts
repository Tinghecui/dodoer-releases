import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it, expect, vi } from "vitest"
import {
  extractReplyFileChanges,
  extractSessionFilesGrouped,
  warmTurnFileChanges,
  writeOverwritePatch,
} from "./session-files"
import { isAddedFileDiff, isRemovedFileDiff } from "./file-path-display"
import type { MessageTurn } from "./types"

function userTurn(id: string, text: string): MessageTurn {
  return {
    id,
    role: "user",
    blocks: [{ type: "text", text }],
    timestamp: "2024-01-01T00:00:00Z",
  }
}

function writeTurn(
  id: string,
  toolId: string,
  filePath: string,
  content: string
): MessageTurn {
  return {
    id,
    role: "assistant",
    blocks: [
      {
        type: "tool_use",
        tool_use_id: toolId,
        tool_name: "Write",
        input_preview: JSON.stringify({ file_path: filePath, content }),
      },
    ],
    timestamp: "2024-01-01T00:00:01Z",
  }
}

describe("extractSessionFilesGrouped", () => {
  it("drops user turns with no edits by default", () => {
    const turns = [
      userTurn("u1", "hello"),
      userTurn("u2", "write a file"),
      writeTurn("a2", "t2", "/repo/src/a.ts", "a\nb\nc\n"),
    ]

    const groups = extractSessionFilesGrouped(turns)

    expect(groups).toHaveLength(1)
    expect(groups[0].userTurnId).toBe("u2")
    expect(groups[0].files).toHaveLength(1)
  })

  it("includeEmpty keeps a placeholder for every user turn, in order", () => {
    const turns = [
      userTurn("u1", "hello"),
      userTurn("u2", "write a file"),
      writeTurn("a2", "t2", "/repo/src/a.ts", "a\nb\nc\n"),
      userTurn("u3", "thanks"),
    ]

    const groups = extractSessionFilesGrouped(turns, { includeEmpty: true })

    // One slot per user message, preserving conversation order.
    expect(groups.map((g) => g.userTurnId)).toEqual(["u1", "u2", "u3"])
    // No-edit turns are placeholders with an empty file list.
    expect(groups[0].files).toEqual([])
    expect(groups[2].files).toEqual([])
    // The edited turn carries the file + line counts the rail surfaces.
    const edited = groups[1]
    expect(edited.userMessage).toBe("write a file")
    expect(edited.files).toHaveLength(1)
    expect(edited.files[0].path).toBe("/repo/src/a.ts")
    expect(edited.files[0].additions).toBeGreaterThan(0)
  })

  it("returns an empty array when there are no user turns", () => {
    expect(extractSessionFilesGrouped([], { includeEmpty: true })).toEqual([])
    expect(extractSessionFilesGrouped([])).toEqual([])
  })

  it("numbers a reused turn's files by their place in each grouping", () => {
    // Per-turn results are memoized by turn object; the id suffix is the
    // file's position in its group, so the same turn object must still get
    // position-dependent ids in different groupings.
    const shared = writeTurn("a1", "t1", "/repo/x.ts", "x\n")
    const alone = extractSessionFilesGrouped([userTurn("u1", "go"), shared])
    const second = extractSessionFilesGrouped([
      userTurn("u1", "go"),
      writeTurn("a0", "t0", "/repo/w.ts", "w\n"),
      shared,
    ])
    expect(alone[0].files.map((f) => f.id)).toEqual(["a1:t1:0:0"])
    expect(second[0].files.map((f) => f.id)).toEqual(["a0:t0:0:0", "a1:t1:0:1"])
  })

  it("reads a replaced turn afresh", () => {
    const before = writeTurn("a1", "t1", "/repo/x.ts", "x\n")
    const after: MessageTurn = {
      ...before,
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "t1",
          tool_name: "Write",
          input_preview: JSON.stringify({
            file_path: "/repo/y.ts",
            content: "y\ny\n",
          }),
        },
      ],
    }
    const u = userTurn("u1", "go")
    expect(extractSessionFilesGrouped([u, before])[0].files[0].path).toBe(
      "/repo/x.ts"
    )
    expect(extractSessionFilesGrouped([u, after])[0].files[0].path).toBe(
      "/repo/y.ts"
    )
  })

  it("和回复卡片一样不算失败的编辑", () => {
    // 同一轮里一次成功的 Edit、一次找不到原文失败的 Edit、一次状态是 failed 的
    // Edit、一次没有 id、紧跟着出错结果的 Edit：导航和回复下方都只算成功那次
    const reply: MessageTurn = {
      id: "a1",
      role: "assistant",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "ok",
          tool_name: "Edit",
          input_preview: JSON.stringify({
            file_path: "/repo/qa-net.txt",
            old_string: "alpha",
            new_string: "alpha2",
          }),
        },
        {
          type: "tool_result",
          tool_use_id: "ok",
          output_preview: "The file has been updated.",
          is_error: false,
        },
        {
          type: "tool_use",
          tool_use_id: "missing",
          tool_name: "Edit",
          input_preview: JSON.stringify({
            file_path: "/repo/qa-net.txt",
            old_string: "two-not-exist",
            new_string: "x",
          }),
        },
        {
          type: "tool_result",
          tool_use_id: "missing",
          output_preview: "String to replace not found in file.",
          is_error: true,
        },
        {
          type: "tool_use",
          tool_use_id: "live-failed",
          tool_name: "Edit",
          status: "failed",
          input_preview: JSON.stringify({
            file_path: "/repo/qa-net.txt",
            old_string: "beta",
            new_string: "beta2",
          }),
        },
        {
          type: "tool_use",
          tool_use_id: null,
          tool_name: "Edit",
          input_preview: JSON.stringify({
            file_path: "/repo/qa-net.txt",
            old_string: "gamma",
            new_string: "gamma2",
          }),
        },
        {
          type: "tool_result",
          tool_use_id: null,
          output_preview: "String to replace not found in file.",
          is_error: true,
        },
      ],
      timestamp: "2024-01-01T00:00:01Z",
    }

    const [group] = extractSessionFilesGrouped([userTurn("u1", "edit"), reply])
    const total = group.files.reduce(
      (sum, f) => ({
        additions: sum.additions + f.additions,
        deletions: sum.deletions + f.deletions,
      }),
      { additions: 0, deletions: 0 }
    )
    expect(total).toEqual({ additions: 1, deletions: 1 })
    expect(group.files).toHaveLength(1)

    const [card] = extractReplyFileChanges([reply])
    expect(total).toEqual({
      additions: card.additions,
      deletions: card.deletions,
    })
  })
})

describe("warmTurnFileChanges", () => {
  /** A write turn that counts how often its blocks are read: to parse it,
   *  and never again while it stays parsed. */
  function countedTurn(id: string) {
    const turn = writeTurn(id, `${id}-t`, `/repo/${id}.ts`, "x\n")
    const blocks = turn.blocks
    const counted = { reads: 0, turn }
    Object.defineProperty(turn, "blocks", {
      get: () => {
        counted.reads += 1
        return blocks
      },
    })
    return counted
  }

  it("parses every turn ahead of the grouping, at once when it fits", () => {
    const a = countedTurn("a1")
    const done = vi.fn()
    warmTurnFileChanges([userTurn("u1", "go"), a.turn], done)
    expect(done).toHaveBeenCalledTimes(1)
    const parsed = a.reads
    expect(parsed).toBeGreaterThan(0)
    const [group] = extractSessionFilesGrouped([userTurn("u1", "go"), a.turn])
    expect(group.files.map((f) => f.path)).toEqual(["/repo/a1.ts"])
    expect(a.reads).toBe(parsed)
  })

  it("lets the main thread go between slices of a long history", async () => {
    const turns = [countedTurn("a1"), countedTurn("a2"), countedTurn("a3")]
    const done = vi.fn()
    // No time to spare: a slice per turn.
    warmTurnFileChanges(
      turns.map((t) => t.turn),
      done,
      0
    )
    expect(done).not.toHaveBeenCalled()
    expect(turns.map((t) => t.reads > 0)).toEqual([true, false, false])
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1))
    expect(turns.map((t) => t.reads > 0)).toEqual([true, true, true])
  })

  it("is done even with a turn it can't parse", () => {
    const broken = writeTurn("a1", "t1", "/repo/x.ts", "x\n")
    Object.defineProperty(broken, "blocks", {
      get: () => {
        throw new Error("unreadable")
      },
    })
    const done = vi.fn()
    warmTurnFileChanges([broken], done)
    expect(done).toHaveBeenCalledTimes(1)
  })
})

describe("the backend's message navigator outline", () => {
  // `full` is a parsed transcript and `outline` what the backend's
  // `nav_outline_turns` makes of it — the Rust test checks that side.
  const vector = JSON.parse(
    readFileSync(
      join(process.cwd(), "src-tauri/tests/fixtures/nav_outline_vector.json"),
      "utf8"
    )
  ) as { full: MessageTurn[]; outline: MessageTurn[] }

  it("indexes exactly like the full transcript", () => {
    expect(
      extractSessionFilesGrouped(vector.outline, { includeEmpty: true })
    ).toEqual(extractSessionFilesGrouped(vector.full, { includeEmpty: true }))
  })

  it("exercises the labels and tool outputs the outline has to keep", () => {
    const groups = extractSessionFilesGrouped(vector.full, {
      includeEmpty: true,
    })
    expect(groups.map((g) => g.userMessage)).toEqual([
      "Make the parser stream its output, then update the docs and the changelog so ...",
      "User message",
      "",
    ])
    const diffOf = (path: string) =>
      groups[0].files.find((f) => f.path === path)?.diff
    // An agent-produced diff (a line starting with "@@ ") is used as-is.
    expect(diffOf("/repo/src/parser.rs")).toMatch(
      /^The file \/repo\/src\/parser\.rs has been updated\.\n@@ /
    )
    // Only the first result that is not an error and has output is read.
    expect(diffOf("/repo/CHANGELOG.md")).toBe(
      "@@ -1,1 +1,3 @@\n ## Unreleased\n+\n+- Streaming parser."
    )
    // A first result without a hunk header falls back to the edit itself,
    // even when a later result has one.
    expect(diffOf("/repo/README.md")).toContain("+new line")
    expect(diffOf("/repo/README.md")).not.toContain("never read")
  })
})

function editTurn(
  id: string,
  toolId: string,
  filePath: string,
  oldString: string,
  newString: string
): MessageTurn {
  return {
    id,
    role: "assistant",
    blocks: [
      {
        type: "tool_use",
        tool_use_id: toolId,
        tool_name: "Edit",
        input_preview: JSON.stringify({
          file_path: filePath,
          old_string: oldString,
          new_string: newString,
        }),
      },
    ],
    timestamp: "2024-01-01T00:00:01Z",
  }
}

function applyPatchTurn(
  id: string,
  toolId: string,
  patch: string
): MessageTurn {
  return {
    id,
    role: "assistant",
    blocks: [
      {
        type: "tool_use",
        tool_use_id: toolId,
        tool_name: "apply_patch",
        input_preview: JSON.stringify({ input: patch }),
      },
    ],
    timestamp: "2024-01-01T00:00:01Z",
  }
}

describe("extractReplyFileChanges", () => {
  it("aggregates the same file edited across sub-turns into one row", () => {
    const first = editTurn("a1", "t1", "/repo/src/a.ts", "one", "one\ntwo")
    const second = editTurn("a2", "t2", "/repo/src/a.ts", "x", "x\ny\nz")

    const soloA = extractReplyFileChanges([first])[0].additions
    const soloB = extractReplyFileChanges([second])[0].additions
    const files = extractReplyFileChanges([first, second])

    // One row per path; edit counts summed across sub-turns; diff chunks joined.
    expect(files).toHaveLength(1)
    expect(files[0].path).toBe("/repo/src/a.ts")
    expect(files[0].additions).toBe(soloA + soloB)
    expect(files[0].diff).toBeTruthy()
  })

  it("does not count a write's trailing newline as an extra line", () => {
    const [file] = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/c2.md", "a\nb\nc\n"),
    ])
    expect(file.additions).toBe(3)
    expect(file.deletions).toBe(0)
  })

  it("a new file written then edited nets out to its current line count", () => {
    const [file] = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/c2.md", "a\nb\nc\n"),
      editTurn("a2", "t2", "/repo/c2.md", "b", "B"),
    ])
    expect(file.additions - file.deletions).toBe(3)
  })

  it("a file created by a patch then patched nets out to its current line count", () => {
    const [file] = extractReplyFileChanges([
      applyPatchTurn(
        "a1",
        "t1",
        "*** Begin Patch\n*** Add File: /repo/c2.md\n+a\n+b\n+c\n*** End Patch"
      ),
      applyPatchTurn(
        "a2",
        "t2",
        "*** Begin Patch\n*** Update File: /repo/c2.md\n@@\n-b\n+B\n*** End Patch"
      ),
    ])
    expect(file.additions - file.deletions).toBe(3)
  })

  it("keeps a new file's content through a patch so a later edit counts right", () => {
    // 3 行的新文件补丁改一行，再去掉最后一个换行：仍是 3 行
    const [file] = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/c2.md", "a\nb\nc\n"),
      applyPatchTurn(
        "a2",
        "t2",
        "*** Begin Patch\n*** Update File: /repo/c2.md\n@@\n a\n-b\n+B\n c\n*** End Patch"
      ),
      editTurn("a3", "t3", "/repo/c2.md", "c\n", "c"),
    ])
    expect(file.additions - file.deletions).toBe(3)
  })

  it("counts a patch line starting with ++ as content, not a file header", () => {
    // 补丁改已有文件：删「-- x」、加「++ y」写成「--- x」「+++ y」
    const [file] = extractReplyFileChanges([
      applyPatchTurn(
        "a1",
        "t1",
        "*** Begin Patch\n*** Update File: /repo/a.lua\n@@\n--- x\n+++ y\n*** End Patch"
      ),
    ])
    expect(file.additions).toBe(1)
    expect(file.deletions).toBe(1)
  })

  it("an edit that adds a newline to a new file counts the extra line", () => {
    // 「b」换成「b\n」：文件从 3 行变成 4 行（多了一个空行）
    const [file] = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/c2.md", "a\nb\nc\n"),
      editTurn("a2", "t2", "/repo/c2.md", "b", "b\n"),
    ])
    expect(file.additions - file.deletions).toBe(4)
  })

  it("the navigator puts a slid blank line where the file diff does", () => {
    // 文件「a\nb\nc\n\n」末尾再加一个空行，后端算出新增在第 5 行
    const turn = editTurn("a2", "t2", "/repo/tail.txt", "c\n", "c\n\n")
    const block = turn.blocks[0]
    if (block.type !== "tool_use") throw new Error("not a tool call")
    block.input_preview = JSON.stringify({
      file_path: "/repo/tail.txt",
      old_string: "c\n",
      new_string: "c\n\n",
      _start_line: 3,
      _change_start_line: 5,
    })
    const [file] = extractReplyFileChanges([turn])
    expect(file.additions).toBe(1)
    expect(file.deletions).toBe(0)
    expect(file.diff).toContain("@@ -3,2 +3,3 @@\n c\n \n+")
  })

  it("a second write to the same file replaces the first one's count", () => {
    const [file] = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/c2.md", "a\nb\nc\n"),
      writeTurn("a2", "t2", "/repo/c2.md", "x\ny\n"),
    ])
    expect(file.additions).toBe(2)
    expect(file.deletions).toBe(0)
  })

  it("lists distinct files as separate rows in first-seen order", () => {
    const files = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/src/b.ts", "x\n"),
      editTurn("a2", "t2", "/repo/src/a.ts", "old", "new"),
    ])

    expect(files.map((f) => f.path)).toEqual([
      "/repo/src/b.ts",
      "/repo/src/a.ts",
    ])
  })

  it("ignores user turns and non-write tool calls", () => {
    const files = extractReplyFileChanges([
      userTurn("u1", "please read the file"),
      {
        id: "a1",
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            tool_use_id: "t1",
            tool_name: "Read",
            input_preview: JSON.stringify({ file_path: "/repo/src/a.ts" }),
          },
          { type: "text", text: "done" },
        ],
        timestamp: "2024-01-01T00:00:01Z",
      },
    ])

    expect(files).toEqual([])
  })

  // The artifacts card splits "new files" from "changed files" by inspecting
  // each aggregated diff. Guard the extraction→classification contract: a write
  // reads as created, an edit reads as modified (not created).
  it("produces diffs the card classifies as created (write) vs modified (edit)", () => {
    const [written] = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/src/new.ts", "line1\nline2\n"),
    ])
    expect(isAddedFileDiff(written.diff)).toBe(true)
    expect(isRemovedFileDiff(written.diff)).toBe(false)

    const [edited] = extractReplyFileChanges([
      editTurn("a2", "t2", "/repo/src/old.ts", "const a = 1", "const a = 2"),
    ])
    expect(isAddedFileDiff(edited.diff)).toBe(false)
    expect(isRemovedFileDiff(edited.diff)).toBe(false)
  })

  it("classifies an apply_patch Add File as created", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: /repo/src/added.ts",
      "+brand new",
      "*** End Patch",
    ].join("\n")

    const [added] = extractReplyFileChanges([applyPatchTurn("a1", "t1", patch)])

    expect(added.path).toBe("/repo/src/added.ts")
    expect(isAddedFileDiff(added.diff)).toBe(true)
  })

  it("flags a deleted file so the card can style it as removed", () => {
    const patch = [
      "*** Begin Patch",
      "*** Delete File: /repo/src/gone.ts",
      "-old line",
      "*** End Patch",
    ].join("\n")

    const files = extractReplyFileChanges([applyPatchTurn("a1", "t1", patch)])

    expect(files).toHaveLength(1)
    expect(files[0].path).toBe("/repo/src/gone.ts")
    expect(isRemovedFileDiff(files[0].diff)).toBe(true)
  })

  // Codex synthesizes some `apply_patch` calls into an edit-shaped payload
  // (no patch text). These must still report +/- and an inline diff.
  it("handles apply_patch with a synthesized {file_path, old_string, new_string} payload", () => {
    const turn: MessageTurn = {
      id: "a1",
      role: "assistant",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "t1",
          tool_name: "apply_patch",
          input_preview: JSON.stringify({
            file_path: "/repo/src/a.ts",
            old_string: "const a = 1",
            new_string: "const a = 2\nconst b = 3",
          }),
        },
      ],
      timestamp: "2024-01-01T00:00:01Z",
    }

    const files = extractReplyFileChanges([turn])

    expect(files).toHaveLength(1)
    expect(files[0].path).toBe("/repo/src/a.ts")
    expect(files[0].additions + files[0].deletions).toBeGreaterThan(0)
    expect(files[0].diff).toBeTruthy()
  })

  it("handles apply_patch with a synthesized {changes:{path:{old_text,new_text}}} payload", () => {
    const turn: MessageTurn = {
      id: "a1",
      role: "assistant",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "t1",
          tool_name: "apply_patch",
          input_preview: JSON.stringify({
            changes: {
              "/repo/src/a.ts": {
                old_text: "one\ntwo",
                new_text: "one\ntwo\nthree",
              },
            },
          }),
        },
      ],
      timestamp: "2024-01-01T00:00:01Z",
    }

    const files = extractReplyFileChanges([turn])

    expect(files).toHaveLength(1)
    expect(files[0].path).toBe("/repo/src/a.ts")
    expect(files[0].additions + files[0].deletions).toBeGreaterThan(0)
    expect(files[0].diff).toBeTruthy()
  })

  it("keeps per-file diffs distinct in a multi-file changes payload (no leakage)", () => {
    const turn: MessageTurn = {
      id: "a1",
      role: "assistant",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "t1",
          tool_name: "apply_patch",
          input_preview: JSON.stringify({
            changes: {
              // One entry carries a nested `diff` (a patch-text key); the deep
              // search must NOT treat it as the whole payload's patch.
              "/repo/src/a.ts": {
                diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
              },
              "/repo/src/b.ts": {
                old_text: "one",
                new_text: "one\ntwo\nthree",
              },
            },
          }),
        },
      ],
      timestamp: "2024-01-01T00:00:01Z",
    }

    const files = extractReplyFileChanges([turn])
    // Exactly the two change keys — no phantom `src/a.ts` row from the nested
    // diff's own `+++ b/src/a.ts` header.
    expect(files.map((f) => f.path)).toEqual([
      "/repo/src/a.ts",
      "/repo/src/b.ts",
    ])

    const byPath = Object.fromEntries(files.map((f) => [f.path, f]))
    const a = byPath["/repo/src/a.ts"]
    const b = byPath["/repo/src/b.ts"]

    // a.ts resolves its own nested diff.
    expect(a.diff ?? "").toContain("+new")
    // b.ts must resolve its OWN change, not inherit a.ts's diff/stats.
    expect(b.diff ?? "").toContain("three")
    expect(b.diff ?? "").not.toContain("+new")
    expect(b.diff ?? "").not.toContain("src/a.ts")
    expect(b.additions).toBeGreaterThan(0)
  })

  // The message navigator shares `extractFilePaths`, so guard it too.
  it("extractSessionFilesGrouped emits no phantom path for a nested-diff changes payload", () => {
    const groups = extractSessionFilesGrouped([
      userTurn("u1", "edit two files"),
      {
        id: "a1",
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            tool_use_id: "t1",
            tool_name: "apply_patch",
            input_preview: JSON.stringify({
              changes: {
                "/repo/src/a.ts": {
                  diff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
                },
                "/repo/src/b.ts": { old_text: "one", new_text: "one\ntwo" },
              },
            }),
          },
        ],
        timestamp: "2024-01-01T00:00:01Z",
      },
    ])

    expect(groups).toHaveLength(1)
    expect(groups[0].files.map((f) => f.path)).toEqual([
      "/repo/src/a.ts",
      "/repo/src/b.ts",
    ])
  })
})

// AI QA #96: a Write the user declined was listed under "new files" although
// the file never existed. Only writes that went through belong in the card.
describe("extractReplyFileChanges: declined and failed writes", () => {
  /** `turn` with the result of its (only) tool call appended, as the parsers
   *  and the live path both do: result in the same turn, paired by id. */
  function withResult(
    turn: MessageTurn,
    result: { isError: boolean; output?: string }
  ): MessageTurn {
    const call = turn.blocks.find((block) => block.type === "tool_use")
    if (!call || call.type !== "tool_use") throw new Error("no tool call")
    return {
      ...turn,
      blocks: [
        ...turn.blocks,
        {
          type: "tool_result",
          tool_use_id: call.tool_use_id,
          output_preview: result.output ?? null,
          is_error: result.isError,
        },
      ],
    }
  }

  const DECLINED =
    "The user doesn't want to proceed with this tool use. The tool use was rejected."

  it("leaves out a write the user declined", () => {
    const files = extractReplyFileChanges([
      withResult(writeTurn("a1", "t1", "/repo/notes.txt", "apple\n"), {
        isError: true,
        output: DECLINED,
      }),
    ])

    expect(files).toEqual([])
  })

  it("leaves out a call a reopened conversation stamps as rejected", () => {
    const turn = writeTurn("a1", "t1", "/repo/notes.txt", "apple\n")
    const [call] = turn.blocks
    if (call.type !== "tool_use") throw new Error("no tool call")

    const files = extractReplyFileChanges([
      {
        ...turn,
        blocks: [
          {
            ...call,
            meta: {
              "codeg.approval": {
                option_kind: "reject_once",
                option_name: "No",
                origin: "user",
                decided_at: "2024-01-01T00:00:02Z",
              },
            },
          },
        ],
      },
    ])

    expect(files).toEqual([])
  })

  it("leaves out an edit that failed", () => {
    const files = extractReplyFileChanges([
      withResult(editTurn("a1", "t1", "/repo/src/a.ts", "old", "new"), {
        isError: true,
        output: "String to replace not found in file.",
      }),
    ])

    expect(files).toEqual([])
  })

  it("leaves out a call whose live status is failed, result or not", () => {
    const turn = editTurn("a1", "t1", "/repo/src/a.ts", "old", "new")
    const [call] = turn.blocks
    if (call.type !== "tool_use") throw new Error("no tool call")

    const files = extractReplyFileChanges([
      { ...turn, blocks: [{ ...call, status: "failed" }] },
    ])

    expect(files).toEqual([])
  })

  it("leaves out an id-less call whose result, right after it, is an error", () => {
    const files = extractReplyFileChanges([
      {
        id: "a1",
        role: "assistant",
        blocks: [
          {
            type: "tool_use",
            tool_use_id: null,
            tool_name: "Write",
            input_preview: JSON.stringify({
              file_path: "/repo/notes.txt",
              content: "apple\n",
            }),
          },
          {
            type: "tool_result",
            tool_use_id: null,
            output_preview: DECLINED,
            is_error: true,
          },
        ],
        timestamp: "2024-01-01T00:00:01Z",
      },
    ])

    expect(files).toEqual([])
  })

  it("keeps a write that succeeded", () => {
    const files = extractReplyFileChanges([
      withResult(writeTurn("a1", "t1", "/repo/notes.txt", "apple\npear\n"), {
        isError: false,
        output: "File created successfully at: /repo/notes.txt",
      }),
    ])

    expect(files).toHaveLength(1)
    expect(files[0].path).toBe("/repo/notes.txt")
    expect(files[0].additions).toBeGreaterThan(0)
    expect(isAddedFileDiff(files[0].diff)).toBe(true)
  })

  // A call with no result is not known to have failed: transcripts that
  // record no result for a write, and a call still in flight, count as before.
  it("keeps a write that has no result", () => {
    const files = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/notes.txt", "apple\n"),
    ])

    expect(files.map((f) => f.path)).toEqual(["/repo/notes.txt"])
  })

  it("counts only the attempt that succeeded when a file failed first", () => {
    const succeeded = withResult(
      editTurn("a2", "t2", "/repo/src/a.ts", "const a = 1", "const a = 2"),
      { isError: false, output: "The file has been updated." }
    )
    const failed = withResult(
      editTurn("a1", "t1", "/repo/src/a.ts", "missing", "one\ntwo\nthree"),
      { isError: true, output: "String to replace not found in file." }
    )

    const alone = extractReplyFileChanges([succeeded])
    const both = extractReplyFileChanges([failed, succeeded])

    expect(both).toHaveLength(1)
    expect(both[0].path).toBe("/repo/src/a.ts")
    expect(both[0].additions).toBe(alone[0].additions)
    expect(both[0].deletions).toBe(alone[0].deletions)
    expect(both[0].diff).toBe(alone[0].diff)
    expect(both[0].diff ?? "").not.toContain("three")
  })

  it("keeps the other files of a reply when one write was declined", () => {
    const files = extractReplyFileChanges([
      withResult(writeTurn("a1", "t1", "/repo/notes.txt", "apple\n"), {
        isError: true,
        output: DECLINED,
      }),
      withResult(writeTurn("a2", "t2", "/repo/kept.txt", "pear\n"), {
        isError: false,
      }),
    ])

    expect(files.map((f) => f.path)).toEqual(["/repo/kept.txt"])
  })
})

describe("新建文件的行数在各处对得上", () => {
  const sumOf = (files: { additions: number; deletions: number }[]) =>
    files.reduce(
      (acc, f) => ({
        additions: acc.additions + f.additions,
        deletions: acc.deletions + f.deletions,
      }),
      { additions: 0, deletions: 0 }
    )

  it("a write's diff has no extra empty line for the trailing newline", () => {
    const [file] = extractReplyFileChanges([
      writeTurn("a1", "t1", "/repo/c2.md", "a\nb\nc\n"),
    ])
    expect(file.diff).toBe(
      "--- /dev/null\n+++ b//repo/c2.md\n@@ -0,0 +1,3 @@\n+a\n+b\n+c"
    )
  })

  it("the navigator's groups count a second write to the same file as replacing the first", () => {
    const [group] = extractSessionFilesGrouped([
      userTurn("u1", "go"),
      writeTurn("a1", "t1", "/repo/c2.md", "a\nb\nc\n"),
      writeTurn("a2", "t2", "/repo/c2.md", "x\ny\n"),
    ])
    expect(sumOf(group.files)).toEqual({ additions: 2, deletions: 0 })
  })

  it("the navigator's groups count a new file edited afterwards by its current lines", () => {
    const turns = [
      userTurn("u1", "go"),
      writeTurn("a1", "t1", "/repo/c2.md", "a\nb\nc\n"),
      editTurn("a2", "t2", "/repo/c2.md", "b", "b\n"),
    ]
    const [group] = extractSessionFilesGrouped(turns)
    const [reply] = extractReplyFileChanges(turns.slice(1))
    expect(sumOf(group.files)).toEqual({ additions: 4, deletions: 0 })
    expect(sumOf(group.files)).toEqual({
      additions: reply.additions,
      deletions: reply.deletions,
    })
  })

  it("counts unified diff body lines that look like file headers", () => {
    // 删「-- x」、加「++ y」：正文写成「--- x」「+++ y」
    const patch =
      "--- a/a.lua\n+++ b/a.lua\n@@ -1,2 +1,2 @@\n ctx\n--- x\n+++ y"
    const [file] = extractReplyFileChanges([applyPatchTurn("a1", "t1", patch)])
    expect(file.path).toBe("a.lua")
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 1,
      deletions: 1,
    })
  })

  it("counts header-like lines in an edit change's unified diff", () => {
    const turn: MessageTurn = {
      id: "a1",
      role: "assistant",
      blocks: [
        {
          type: "tool_use",
          tool_use_id: "t1",
          tool_name: "Edit",
          input_preview: JSON.stringify({
            changes: {
              "/repo/a.lua": {
                diff: "--- a/a.lua\n+++ b/a.lua\n@@ -1 +1 @@\n--- x\n+++ y",
              },
            },
          }),
        },
      ],
      timestamp: "2024-01-01T00:00:01Z",
    }
    const [file] = extractReplyFileChanges([turn])
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 1,
      deletions: 1,
    })
  })
})

describe("整篇写入已经存在的文件算修改", () => {
  // Claude Code 覆盖已有文件时，历史里的结果是按 structuredPatch 重建的补丁；
  // 新建文件的结果没有补丁（「File created successfully at: …」）
  const OVERWRITE_PATCH =
    "--- a//repo/notes.md\n+++ b//repo/notes.md\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c"

  function writeWithOutput(
    id: string,
    toolId: string,
    content: string,
    output: string
  ): MessageTurn {
    const turn = writeTurn(id, toolId, "/repo/notes.md", content)
    return {
      ...turn,
      blocks: [
        ...turn.blocks,
        {
          type: "tool_result",
          tool_use_id: toolId,
          output_preview: output,
          is_error: false,
        },
      ],
    }
  }

  it("shows an overwrite of an existing file as a modification with the patch's counts", () => {
    const [file] = extractReplyFileChanges([
      writeWithOutput("a1", "t1", "a\nB\nc\n", OVERWRITE_PATCH),
    ])
    expect(isAddedFileDiff(file.diff)).toBe(false)
    expect(file.diff).toBe(OVERWRITE_PATCH)
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 1,
      deletions: 1,
    })
  })

  it("a deleted body line that reads like a /dev/null header still counts as an overwrite", () => {
    // 被删的正文是「-- /dev/null」，补丁里写成「--- /dev/null」，不是文件头
    const patch =
      "--- a//repo/notes.md\n+++ b//repo/notes.md\n@@ -1,3 +1,3 @@\n a\n--- /dev/null\n+B\n c"
    expect(writeOverwritePatch(patch)).toBe(patch)
    const [file] = extractReplyFileChanges([
      writeWithOutput("a1", "t1", "a\nB\nc\n", patch),
    ])
    expect(isAddedFileDiff(file.diff)).toBe(false)
    expect(file.diff).toBe(patch)
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 1,
      deletions: 1,
    })
  })

  it("the navigator counts an overwrite like the reply card", () => {
    const [group] = extractSessionFilesGrouped([
      userTurn("u1", "go"),
      writeWithOutput("a1", "t1", "a\nB\nc\n", OVERWRITE_PATCH),
    ])
    expect(group.files).toHaveLength(1)
    expect(isAddedFileDiff(group.files[0].diff)).toBe(false)
    expect({
      additions: group.files[0].additions,
      deletions: group.files[0].deletions,
    }).toEqual({ additions: 1, deletions: 1 })
  })

  it("a file created in the reply and then overwritten stays new with its current lines", () => {
    const turns = [
      writeWithOutput(
        "a1",
        "t1",
        "a\nb\nc\n",
        "File created successfully at: /repo/notes.md"
      ),
      writeWithOutput("a2", "t2", "a\nB\nc\n", OVERWRITE_PATCH),
    ]
    const [file] = extractReplyFileChanges(turns)
    expect(isAddedFileDiff(file.diff)).toBe(true)
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 3,
      deletions: 0,
    })
    const [group] = extractSessionFilesGrouped([userTurn("u1", "go"), ...turns])
    expect(group.files.reduce((sum, f) => sum + f.additions, 0)).toBe(3)
  })

  // 先整篇覆盖原有的两行文件，再改其中一行：显示这一轮的净改动，不是两次相加
  const REWRITE_PATCH =
    "--- a//repo/notes.md\n+++ b//repo/notes.md\n@@ -1,2 +1,2 @@\n-line1\n-line2-edited\n+alpha\n+beta"

  function rewriteThenEdit(): MessageTurn[] {
    return [
      writeWithOutput("a1", "t1", "alpha\nbeta\n", REWRITE_PATCH),
      editTurn("a2", "t2", "/repo/notes.md", "beta", "beta-edited"),
    ]
  }

  it("覆盖后再编辑，回复卡片显示这一轮的净改动", () => {
    const [file] = extractReplyFileChanges(rewriteThenEdit())
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 2,
      deletions: 2,
    })
  })

  it("覆盖后再编辑，消息导航各条相加也是净改动", () => {
    const [group] = extractSessionFilesGrouped([
      userTurn("u1", "go"),
      ...rewriteThenEdit(),
    ])
    expect({
      additions: group.files.reduce((sum, f) => sum + f.additions, 0),
      deletions: group.files.reduce((sum, f) => sum + f.deletions, 0),
    }).toEqual({ additions: 2, deletions: 2 })
  })

  it("覆盖补丁和写入的内容对不上、反推不出原文时，照旧相加", () => {
    // 补丁新的一边是 alpha / beta，写入的却是 gamma：不知道原文
    const [file] = extractReplyFileChanges([
      writeWithOutput("a1", "t1", "gamma\n", REWRITE_PATCH),
      editTurn("a2", "t2", "/repo/notes.md", "gamma", "gamma-edited"),
    ])
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 3,
      deletions: 3,
    })
  })

  // 实时跑完、没刷新时：后端把 Claude 的 Write 按 diff 块重建成编辑的样子
  // （old_string 是整篇旧文件、new_string 是新内容），结果里没有 @@ 补丁，
  // 前端按输入的样子把它认成 edit
  function liveRewrite(id: string, toolId: string): MessageTurn {
    return editTurn(
      id,
      toolId,
      "/repo/notes.md",
      "line1\nline2-edited\n",
      "alpha\nbeta\n"
    )
  }

  it("实时形状的整篇覆盖后再编辑，回复卡片显示这一轮的净改动", () => {
    const [file] = extractReplyFileChanges([
      liveRewrite("a1", "t1"),
      editTurn("a2", "t2", "/repo/notes.md", "beta", "beta-edited"),
    ])
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 2,
      deletions: 2,
    })
  })

  it("实时形状的整篇覆盖后再编辑，消息导航各条相加也是净改动", () => {
    const [group] = extractSessionFilesGrouped([
      userTurn("u1", "go"),
      liveRewrite("a1", "t1"),
      editTurn("a2", "t2", "/repo/notes.md", "beta", "beta-edited"),
    ])
    expect({
      additions: group.files.reduce((sum, f) => sum + f.additions, 0),
      deletions: group.files.reduce((sum, f) => sum + f.deletions, 0),
    }).toEqual({ additions: 2, deletions: 2 })
  })

  it("第二步改的内容不在第一步的新内容里时，照旧相加", () => {
    const turns = [
      liveRewrite("a1", "t1"),
      editTurn("a2", "t2", "/repo/notes.md", "gamma", "gamma-edited"),
    ]
    const [file] = extractReplyFileChanges(turns)
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 3,
      deletions: 3,
    })
    const [group] = extractSessionFilesGrouped([userTurn("u1", "go"), ...turns])
    expect({
      additions: group.files.reduce((sum, f) => sum + f.additions, 0),
      deletions: group.files.reduce((sum, f) => sum + f.deletions, 0),
    }).toEqual({ additions: 3, deletions: 3 })
  })

  it("第一步只是一段编辑、之后全文替换（replace_all）时，不往那一段上套，照旧相加", () => {
    // 全文替换会改到那一段以外的地方，只套在那一段上会少算
    const replaceAll = editTurn("a2", "t2", "/repo/notes.md", "foo", "bar")
    const block = replaceAll.blocks[0] as { input_preview: string }
    block.input_preview = JSON.stringify({
      ...JSON.parse(block.input_preview),
      replace_all: true,
    })
    const turns = [
      editTurn("a1", "t1", "/repo/notes.md", "foo(1)", "foo(2)"),
      replaceAll,
    ]
    const [file] = extractReplyFileChanges(turns)
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 2,
      deletions: 2,
    })
    const [group] = extractSessionFilesGrouped([userTurn("u1", "go"), ...turns])
    expect({
      additions: group.files.reduce((sum, f) => sum + f.additions, 0),
      deletions: group.files.reduce((sum, f) => sum + f.deletions, 0),
    }).toEqual({ additions: 2, deletions: 2 })
  })

  it("第一步只是一段编辑、之后整篇写入时，不拿那一段和全文比，照旧相加", () => {
    const [file] = extractReplyFileChanges([
      editTurn("a1", "t1", "/repo/notes.md", "b", "B"),
      writeWithOutput("a2", "t2", "a\nB\nc\n", OVERWRITE_PATCH),
    ])
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 2,
      deletions: 2,
    })
  })

  it("补丁只覆盖文件中间一段时，用写入的内容补齐没变的行", () => {
    // 原文 a..f，只改了 d；补丁只带 b..f 这一段
    const patch =
      "--- a//repo/notes.md\n+++ b//repo/notes.md\n@@ -2,5 +2,5 @@\n b\n c\n-d\n+D\n e\n f"
    const [file] = extractReplyFileChanges([
      writeWithOutput("a1", "t1", "a\nb\nc\nD\ne\nf\n", patch),
      editTurn("a2", "t2", "/repo/notes.md", "D", "d"),
    ])
    // 改回去了：净改动为零
    expect({ additions: file.additions, deletions: file.deletions }).toEqual({
      additions: 0,
      deletions: 0,
    })
  })
})

describe("Edit 只在末尾加一个空行", () => {
  it("改动统计是 +1 -0，导航有 diff", () => {
    const [file] = extractReplyFileChanges([
      editTurn("a1", "t1", "/repo/two.txt", "y", "y\n"),
    ])
    expect(file.additions).toBe(1)
    expect(file.deletions).toBe(0)
    expect(file.diff).toBeTruthy()
    expect(file.diff).toMatch(/^\+$/m)

    const [group] = extractSessionFilesGrouped([
      userTurn("u1", "go"),
      editTurn("a1", "t1", "/repo/two.txt", "y", "y\n"),
    ])
    expect(group.files[0].additions).toBe(1)
    expect(group.files[0].diff).toBeTruthy()
  })
})

describe("两段都以换行结尾的普通编辑", () => {
  it("diff 的块头行数和正文对得上，不多出空的上下文行", () => {
    const [file] = extractReplyFileChanges([
      editTurn("a1", "t1", "/repo/two.txt", "a\n", "b\n"),
    ])
    expect(file.additions).toBe(1)
    expect(file.deletions).toBe(1)
    expect(file.diff).toContain("@@ -1,1 +1,1 @@")
    expect(file.diff?.trimEnd().endsWith("+b")).toBe(true)
  })
})
