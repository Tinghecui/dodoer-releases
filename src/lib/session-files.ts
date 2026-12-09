import type { ContentBlock, MessageTurn } from "./types"
import { normalizeToolName } from "./tool-call-normalization"
import {
  applyPatchHunks,
  applyTextEdits,
  countUnifiedDiffLineChanges,
  editFragmentTextsAt,
  estimateChangedLineStats,
  estimateEditFragmentStats,
  splitNormalizedLines,
  textEditsLineDelta,
  type TextEdit,
} from "./line-change-stats"
import { generateUnifiedDiff } from "./unified-diff-generator"
import { approvalFromMeta } from "./activity/approval"
import { countLines } from "./activity/format"

export type FileOperation = "read" | "edit" | "write" | "apply_patch"

export interface SessionFileChange {
  path: string
  operations: FileOperation[]
}

export interface FileChangeStat {
  id: string
  path: string
  additions: number
  deletions: number
  diff: string | null
}

export interface UserMessageGroup {
  userTurnId: string
  userMessage: string
  timestamp: string
  files: FileChangeStat[]
}

interface DiffStat {
  additions: number
  deletions: number
}

interface EditChangePreview {
  oldText: string
  newText: string
  unifiedDiff: string | null
}

interface DiffSection extends DiffStat {
  chunk: string
}

const WRITE_OPS = new Set<string>(["edit", "write", "apply_patch"])
const FILE_OPS = new Set<string>(["read", "edit", "write", "apply_patch"])

const NESTED_PAYLOAD_KEYS = ["input", "arguments", "params", "payload"]

const PATH_KEYS = [
  "file_path",
  "filePath",
  "path",
  "target_file",
  "targetFile",
  "filename",
  "notebook_path",
] as const

const PATCH_TEXT_KEYS = [
  "patch",
  "content",
  "diff",
  "unified_diff",
  "unifiedDiff",
  "input",
  "command",
  "cmd",
  "script",
] as const

const EDIT_CHANGE_OLD_KEYS = [
  "old_string",
  "oldString",
  "old_text",
  "oldText",
  "old",
  "before",
  "source",
  "original",
]

const EDIT_CHANGE_NEW_KEYS = [
  "new_string",
  "newString",
  "new_text",
  "newText",
  "new_content",
  "newContent",
  "new",
  "replacement",
  "after",
  "after_text",
  "afterText",
  "updated",
  "updated_text",
  "updatedText",
  "content",
  "new_source",
  "newSource",
  "text",
]

const EDIT_CHANGE_DIFF_KEYS = ["diff", "patch", "unified_diff", "unifiedDiff"]

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/")
}

function asObjectLike(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }

  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed.startsWith("{")) return null

  try {
    const parsed = JSON.parse(trimmed)
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function parseInputObject(
  inputPreview: string | null
): Record<string, unknown> | null {
  if (!inputPreview) return null
  return asObjectLike(inputPreview)
}

function findStringFieldDeep(
  value: unknown,
  keys: readonly string[],
  depth: number = 0
): string | null {
  if (depth > 4) return null

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStringFieldDeep(item, keys, depth + 1)
      if (found) return found
    }
    return null
  }

  const obj = asObjectLike(value)
  if (!obj) return null

  for (const key of keys) {
    const direct = obj[key]
    if (typeof direct === "string" && direct.trim().length > 0) {
      return direct
    }
  }

  for (const nestedKey of NESTED_PAYLOAD_KEYS) {
    const found = findStringFieldDeep(obj[nestedKey], keys, depth + 1)
    if (found) return found
  }

  for (const nestedValue of Object.values(obj)) {
    const found = findStringFieldDeep(nestedValue, keys, depth + 1)
    if (found) return found
  }

  return null
}

function findObjectFieldDeep(
  value: unknown,
  key: string,
  depth: number = 0
): Record<string, unknown> | null {
  if (depth > 4) return null

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findObjectFieldDeep(item, key, depth + 1)
      if (found) return found
    }
    return null
  }

  const obj = asObjectLike(value)
  if (!obj) return null

  const direct = asObjectLike(obj[key])
  if (direct) return direct

  for (const nestedKey of NESTED_PAYLOAD_KEYS) {
    const found = findObjectFieldDeep(obj[nestedKey], key, depth + 1)
    if (found) return found
  }

  for (const nestedValue of Object.values(obj)) {
    const found = findObjectFieldDeep(nestedValue, key, depth + 1)
    if (found) return found
  }

  return null
}

function firstStringField(
  value: Record<string, unknown>,
  keys: readonly string[]
): string | null {
  for (const key of keys) {
    const field = value[key]
    if (typeof field === "string") {
      return field
    }
  }

  return null
}

function unescapeInlineEscapes(text: string): string {
  return text
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
}

function decodeJsonEscapedString(value: string): string {
  return value.replace(/\\"/g, '"').replace(/\\\//g, "/").replace(/\\\\/g, "\\")
}

function normalizeDiffPath(rawPath: string | null): string | null {
  if (!rawPath) return null

  const trimmed = rawPath.trim()
  if (!trimmed || trimmed === "/dev/null") return null

  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return normalizePath(trimmed.slice(2))
  }

  return normalizePath(trimmed)
}

function isDiffAddedLine(line: string): boolean {
  return line.startsWith("+") && !line.startsWith("+++")
}

function isDiffDeletedLine(line: string): boolean {
  return line.startsWith("-") && !line.startsWith("---")
}

// 有 @@ 头时按头里声明的行数逐行算：正文里「--- x」「+++ x」这种内容行
// （删「-- x」、加「++ x」）不会被当成文件头跳过
function countDiffLines(text: string): DiffStat {
  return countUnifiedDiffLineChanges(text)
}

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

// 只用于字符串替换式编辑的两段片段：只有一边以换行结尾时两边补齐再比，末尾只加
// 空行的编辑才生成得出 diff（见 editFragmentTexts）
// 有后端算的插入起始行时，把插入挪到整个文件 diff 放的位置（见 editFragmentTextsAt）
function buildUnifiedDiff(
  filePath: string,
  oldText: string,
  newText: string,
  startLine?: number,
  changeStartLine?: number
): string | null {
  const padded = editFragmentTextsAt(
    oldText,
    newText,
    startLine,
    changeStartLine
  )
  return generateUnifiedDiff(padded.oldText, padded.newText, filePath)
}

function parseEditChangeValue(value: unknown): EditChangePreview | null {
  if (typeof value === "string") {
    return {
      oldText: "",
      newText: value,
      unifiedDiff: null,
    }
  }

  const record = asObjectLike(value)
  if (!record) return null

  const oldText =
    firstStringField(record, EDIT_CHANGE_OLD_KEYS) ??
    findStringFieldDeep(record, [
      "old_string",
      "old_text",
      "before_text",
      "old",
    ]) ??
    ""

  const newText =
    firstStringField(record, EDIT_CHANGE_NEW_KEYS) ??
    findStringFieldDeep(record, [
      "new_string",
      "new_text",
      "after_text",
      "new",
    ]) ??
    ""

  const unifiedDiff =
    firstStringField(record, EDIT_CHANGE_DIFF_KEYS) ??
    findStringFieldDeep(record, ["diff"]) ??
    null

  if (!oldText && !newText && !unifiedDiff) {
    return null
  }

  return {
    oldText,
    newText,
    unifiedDiff:
      unifiedDiff && unifiedDiff.trim().length > 0 ? unifiedDiff : null,
  }
}

function collectEditChangeValues(value: unknown): EditChangePreview[] {
  if (value === null || value === undefined) return []

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectEditChangeValues(item))
  }

  const single = parseEditChangeValue(value)
  if (single) return [single]

  const record = asObjectLike(value)
  if (!record) return []

  return Object.values(record).flatMap((item) => collectEditChangeValues(item))
}

function pickValueByNormalizedPath(
  record: Record<string, unknown>,
  filePath: string
): unknown {
  if (filePath in record) return record[filePath]

  const escapedPath = filePath.replace(/\//g, "\\/")
  if (escapedPath in record) return record[escapedPath]

  for (const [key, value] of Object.entries(record)) {
    const normalizedKey = normalizePath(decodeJsonEscapedString(key.trim()))
    if (normalizedKey === filePath) {
      return value
    }
  }

  return undefined
}

function buildChunkFromEditChange(
  filePath: string,
  change: EditChangePreview
): string | null {
  if (change.unifiedDiff) {
    return change.unifiedDiff.trim()
  }

  return buildUnifiedDiff(filePath, change.oldText, change.newText)
}

function extractPatchTextFromInputPreview(
  inputPreview: string | null
): string | null {
  if (!inputPreview) return null

  const parsed = parseInputObject(inputPreview)
  const parsedPatchText = parsed
    ? findStringFieldDeep(parsed, PATCH_TEXT_KEYS)
    : null

  const candidates = [parsedPatchText, inputPreview]

  for (const candidate of candidates) {
    if (!candidate) continue

    const normalized = unescapeInlineEscapes(candidate.trim())
    if (!normalized) continue

    const block = normalized.match(
      /(\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch(?:\n|$))/m
    )?.[1]
    if (block) return block.trim()

    if (normalized.includes("*** Update File:")) return normalized
    if (/^diff --git /m.test(normalized)) return normalized
    if (/^--- .+/m.test(normalized) && /^\+\+\+ .+/m.test(normalized)) {
      return normalized
    }
  }

  return null
}

function parseApplyPatchSections(patchText: string): Map<string, DiffSection> {
  const sections = new Map<string, DiffSection>()

  let currentPath: string | null = null
  let currentLines: string[] = []
  let additions = 0
  let deletions = 0

  const flush = () => {
    if (!currentPath || currentLines.length === 0) return

    const chunk = currentLines.join("\n").trim()
    if (!chunk) return

    const existing = sections.get(currentPath)
    if (!existing) {
      sections.set(currentPath, { chunk, additions, deletions })
      return
    }

    sections.set(currentPath, {
      chunk: `${existing.chunk}\n${chunk}`,
      additions: existing.additions + additions,
      deletions: existing.deletions + deletions,
    })
  }

  const beginMarkers = [
    "*** Update File: ",
    "*** Add File: ",
    "*** Delete File: ",
  ]

  for (const line of patchText.split("\n")) {
    const marker = beginMarkers.find((prefix) => line.startsWith(prefix))
    if (marker) {
      flush()

      currentPath = normalizeDiffPath(line.slice(marker.length))
      currentLines = [line]
      additions = 0
      deletions = 0
      continue
    }

    if (!currentPath) continue

    currentLines.push(line)
    if (line.startsWith("*** Move to: ")) {
      const movedPath = normalizeDiffPath(line.slice(13))
      if (movedPath) currentPath = movedPath
      continue
    }
    // 补丁段里没有 unified diff 的文件头：「++ x」「-- x」写出来的
    // 「+++ x」「--- x」也是内容行
    if (line.startsWith("+")) additions += 1
    if (line.startsWith("-")) deletions += 1
  }

  flush()
  return sections
}

function parseUnifiedDiffSections(diffText: string): Map<string, DiffSection> {
  const sections = new Map<string, DiffSection>()

  let currentPath: string | null = null
  let currentLines: string[] = []
  let additions = 0
  let deletions = 0

  const flush = () => {
    if (!currentPath || currentLines.length === 0) return

    const chunk = currentLines.join("\n").trim()
    if (!chunk) return

    const existing = sections.get(currentPath)
    if (!existing) {
      sections.set(currentPath, { chunk, additions, deletions })
      return
    }

    sections.set(currentPath, {
      chunk: `${existing.chunk}\n${chunk}`,
      additions: existing.additions + additions,
      deletions: existing.deletions + deletions,
    })
  }

  // 当前 @@ 块还剩几行旧文、几行新文没读：没读完时每一行都是正文，
  // 「--- x」「+++ x」也不是文件头
  let oldRemaining = 0
  let newRemaining = 0

  for (const line of diffText.split("\n")) {
    // 正文行只会以空格、+、-、\ 开头（空行是省了空格的上下文）；别的开头
    // 说明 @@ 头写的行数不对，这块提前结束
    const inHunk =
      currentPath !== null &&
      (oldRemaining > 0 || newRemaining > 0) &&
      (line === "" || /^[ +\-\\]/.test(line))
    if (inHunk) {
      currentLines.push(line)
      if (line.startsWith("\\")) continue // "\ No newline at end of file"
      if (line.startsWith("+")) {
        additions += 1
        newRemaining -= 1
      } else if (line.startsWith("-")) {
        deletions += 1
        oldRemaining -= 1
      } else {
        oldRemaining -= 1
        newRemaining -= 1
      }
      continue
    }
    oldRemaining = 0
    newRemaining = 0

    if (line.startsWith("diff --git ")) {
      flush()

      const match = line.match(/^diff --git\s+a\/(.+?)\s+b\/(.+)$/)
      currentPath = normalizeDiffPath(match?.[2] ?? null)
      currentLines = [line]
      additions = 0
      deletions = 0
      continue
    }

    if (line.startsWith("--- ")) {
      const maybePath = normalizeDiffPath(line.slice(4))
      if (!currentPath && maybePath) {
        flush()
        currentPath = maybePath
        currentLines = []
        additions = 0
        deletions = 0
      }

      if (currentPath) currentLines.push(line)
      continue
    }

    if (line.startsWith("+++ ")) {
      const maybePath = normalizeDiffPath(line.slice(4))
      if (maybePath && maybePath !== currentPath) {
        flush()
        currentPath = maybePath
        currentLines = []
        additions = 0
        deletions = 0
      }

      if (currentPath) currentLines.push(line)
      continue
    }

    if (!currentPath) continue

    currentLines.push(line)
    const hunk = HUNK_HEADER.exec(line)
    if (hunk) {
      // 省略行数时是 1（`@@ -a +c @@`）
      oldRemaining = hunk[1] === undefined ? 1 : Number(hunk[1])
      newRemaining = hunk[2] === undefined ? 1 : Number(hunk[2])
      continue
    }
    if (isDiffAddedLine(line)) additions += 1
    if (isDiffDeletedLine(line)) deletions += 1
  }

  flush()
  return sections
}

function extractPathsFromPatchText(patchText: string): string[] {
  const applyPatchSections = parseApplyPatchSections(patchText)
  if (applyPatchSections.size > 0) {
    return Array.from(applyPatchSections.keys())
  }

  const unifiedDiffSections = parseUnifiedDiffSections(patchText)
  if (unifiedDiffSections.size > 0) {
    return Array.from(unifiedDiffSections.keys())
  }

  return []
}

function extractFilePaths(inputPreview: string | null): string[] {
  if (!inputPreview) return []

  const paths = new Set<string>()
  const parsed = parseInputObject(inputPreview)

  if (parsed) {
    const directPath = findStringFieldDeep(parsed, PATH_KEYS)
    if (directPath) {
      paths.add(normalizePath(directPath))
    }

    const editChanges = findObjectFieldDeep(parsed, "changes")
    if (editChanges) {
      for (const path of Object.keys(editChanges)) {
        const normalized = normalizePath(path.trim())
        if (normalized) paths.add(normalized)
      }
    }
  }

  // Skip patch-text extraction for edit-shaped inputs: their authoritative
  // paths are the `changes` keys / `file_path` above. Running it anyway would
  // let `extractPatchTextFromInputPreview`'s deep `diff`-field search surface a
  // nested diff's own header path as a phantom file (e.g. `src/a.ts` alongside
  // the real `/repo/src/a.ts`).
  if (!isEditShapedInput(parsed)) {
    const patchText = extractPatchTextFromInputPreview(inputPreview)
    if (patchText) {
      for (const path of extractPathsFromPatchText(patchText)) {
        paths.add(path)
      }
    }
  }

  if (paths.size === 0) {
    const match = inputPreview.match(
      /"(?:file_path|filePath|path|target_file|targetFile|notebook_path)"\s*:\s*"((?:[^"\\]|\\.)+)"/
    )
    if (match?.[1]) {
      paths.add(normalizePath(decodeJsonEscapedString(match[1])))
    }
  }

  return Array.from(paths)
}

/**
 * True when a tool input is an edit descriptor (`{file_path, old_string,
 * new_string}` or `{changes:{path:{...}}}`) rather than V4A/unified patch text.
 * Some agents (e.g. Codex) synthesize `apply_patch` edits this way. Callers use
 * it to keep such inputs out of the patch-text path, because
 * `extractPatchTextFromInputPreview` deep-searches nested `diff` fields — so a
 * multi-file `changes` payload where one entry carries a `diff` would otherwise
 * (a) leak that file's diff/stats onto its siblings and (b) emit a phantom path
 * from the nested diff's own header.
 */
function isEditShapedInput(parsed: Record<string, unknown> | null): boolean {
  if (!parsed) return false
  if (findObjectFieldDeep(parsed, "changes")) return true
  if (typeof parsed.old_string === "string") return true
  if (typeof parsed.new_string === "string") return true
  return false
}

function computeLineDiff(
  op: string,
  inputPreview: string | null,
  filePath?: string
): DiffStat | null {
  if (!inputPreview) return null

  const normalizedPath = filePath ? normalizePath(filePath) : null
  const parsed = parseInputObject(inputPreview)

  if (op === "edit") {
    if (parsed && normalizedPath) {
      const changes = findObjectFieldDeep(parsed, "changes")
      const changeValue = changes
        ? pickValueByNormalizedPath(changes, normalizedPath)
        : undefined
      const changeValues = collectEditChangeValues(changeValue)

      if (changeValues.length > 0) {
        let additions = 0
        let deletions = 0

        for (const change of changeValues) {
          if (change.unifiedDiff) {
            const diff = countDiffLines(change.unifiedDiff)
            additions += diff.additions
            deletions += diff.deletions
            continue
          }

          const estimated = estimateEditFragmentStats(
            change.oldText,
            change.newText
          )
          additions += estimated.additions
          deletions += estimated.deletions
        }

        return { additions, deletions }
      }
    }

    if (!parsed) return null

    const oldStr =
      typeof parsed.old_string === "string" ? parsed.old_string : ""
    const newStr =
      typeof parsed.new_string === "string" ? parsed.new_string : ""

    if (!oldStr && !newStr) return null

    return estimateEditFragmentStats(oldStr, newStr)
  }

  if (op === "write") {
    if (!parsed) return null

    const content = typeof parsed.content === "string" ? parsed.content : ""
    if (!content) return null

    return {
      additions: countLines(content),
      deletions: 0,
    }
  }

  if (op === "apply_patch") {
    // Edit-shaped synthesized payloads must go through the `edit` logic, which
    // resolves the change object per path — otherwise a nested `diff` field
    // gets treated as the whole patch and misattributed across files.
    if (isEditShapedInput(parsed)) {
      return computeLineDiff("edit", inputPreview, filePath)
    }

    const patchText = extractPatchTextFromInputPreview(inputPreview)
    if (!patchText) {
      // Any remaining apply_patch payload with no real patch text — fall back
      // to edit stats so the file still reports +/- instead of a misleading
      // +0/-0.
      return computeLineDiff("edit", inputPreview, filePath)
    }

    const applyPatchSections = parseApplyPatchSections(patchText)
    if (normalizedPath && applyPatchSections.has(normalizedPath)) {
      const section = applyPatchSections.get(normalizedPath)
      if (section) {
        return {
          additions: section.additions,
          deletions: section.deletions,
        }
      }
    }

    const unifiedDiffSections = parseUnifiedDiffSections(patchText)
    if (normalizedPath && unifiedDiffSections.has(normalizedPath)) {
      const section = unifiedDiffSections.get(normalizedPath)
      if (section) {
        return {
          additions: section.additions,
          deletions: section.deletions,
        }
      }
    }

    const total = countDiffLines(patchText)
    if (total.additions === 0 && total.deletions === 0) {
      return null
    }

    return total
  }

  return null
}

/**
 * 一次操作对某个文件做了什么，用来算新文件现在有几行：
 * - `created`：这次是新建（write 整篇写入，或补丁的 `*** Add File:`），值是写入的内容；
 * - `edits`：这次是字符串替换式的编辑，能套到已知内容上；
 * - `patchHunks`：这次是补丁的 `*** Update File:` 段，值是段里的正文，也能套到已知内容上；
 * 都不是时三个都是 null，只能用增删数。
 */
function describeFileOp(
  op: string,
  inputPreview: string | null,
  filePath: string
): {
  created: string | null
  edits: TextEdit[] | null
  patchHunks: string[] | null
} {
  const none = { created: null, edits: null, patchHunks: null }
  if (!inputPreview) return none
  const parsed = parseInputObject(inputPreview)

  if (op === "write") {
    const content =
      parsed && typeof parsed.content === "string" ? parsed.content : null
    return { created: content, edits: null, patchHunks: null }
  }

  if (op === "apply_patch" && !isEditShapedInput(parsed)) {
    const patchText = extractPatchTextFromInputPreview(inputPreview)
    if (!patchText) return none
    const bodies = parseApplyPatchFileBodies(patchText)
    const added = bodies.added.get(filePath)
    if (added !== undefined) {
      return { created: added, edits: null, patchHunks: null }
    }
    return {
      created: null,
      edits: null,
      patchHunks: bodies.updated.get(filePath) ?? null,
    }
  }

  if (op !== "edit" && op !== "apply_patch") return none
  if (!parsed) return none

  const changes = findObjectFieldDeep(parsed, "changes")
  if (changes) {
    const changeValues = collectEditChangeValues(
      pickValueByNormalizedPath(changes, filePath)
    )
    if (changeValues.length === 0) return none
    // 带 unified diff 的改动没有原文和新文，套不到内容上
    if (changeValues.some((change) => change.unifiedDiff)) return none
    return {
      created: null,
      edits: changeValues.map((change) => ({
        oldText: change.oldText,
        newText: change.newText,
      })),
      patchHunks: null,
    }
  }

  const oldText = typeof parsed.old_string === "string" ? parsed.old_string : ""
  const newText = typeof parsed.new_string === "string" ? parsed.new_string : ""
  if (!oldText && !newText) return none
  return {
    created: null,
    edits: [{ oldText, newText, replaceAll: parsed.replace_all === true }],
    patchHunks: null,
  }
}

/**
 * 补丁里 `*** Add File:` 新建的每个文件和它写入的内容（`+` 开头的行），
 * 以及 `*** Update File:` 改的每个文件和段里的正文（改名的按新名字记）。
 */
function parseApplyPatchFileBodies(patchText: string): {
  added: Map<string, string>
  updated: Map<string, string[]>
} {
  const added = new Map<string, string[]>()
  const updated = new Map<string, string[]>()
  let addLines: string[] | null = null
  let updatePath: string | null = null
  let updateLines: string[] | null = null
  for (const line of patchText.split("\n")) {
    if (line.startsWith("*** Move to: ") && updatePath && updateLines) {
      const moved = normalizeDiffPath(line.slice(13))
      if (moved) {
        updated.delete(updatePath)
        updatePath = moved
        updated.set(moved, updateLines)
      }
      continue
    }
    if (line.startsWith("*** End of File")) continue
    if (line.startsWith("*** ")) {
      addLines = null
      updatePath = null
      updateLines = null
      if (line.startsWith("*** Add File: ")) {
        const path = normalizeDiffPath(line.slice(14))
        if (path) {
          addLines = []
          added.set(path, addLines)
        }
      } else if (line.startsWith("*** Update File: ")) {
        const path = normalizeDiffPath(line.slice(17))
        if (path) {
          updatePath = path
          updateLines = updated.get(path) ?? []
          updated.set(path, updateLines)
        }
      }
      continue
    }
    if (addLines && line.startsWith("+")) addLines.push(line.slice(1))
    updateLines?.push(line)
  }
  const result = new Map<string, string>()
  for (const [path, lines] of added) {
    result.set(path, lines.length > 0 ? `${lines.join("\n")}\n` : "")
  }
  return { added: result, updated }
}

type FileOpDescriptor = ReturnType<typeof describeFileOp>

/** 一个文件到目前为止的增删，回复卡片和消息导航按同一种算法累计。 */
interface FileLineState {
  additions: number
  deletions: number
  // 新建过（write / 补丁 Add File）：additions 记的是文件现在的行数
  created: boolean
  // 新建过的文件现在的内容，套不上编辑以后就不知道了（null）；原有文件知道
  // baseline 时也记，用来算这一轮的净改动
  content: string | null
  // 原有文件在这一轮改之前的全文：第一次改它的是整篇覆盖、能从覆盖补丁和写入
  // 的内容反推出原文时才知道，知道了 additions / deletions 记的是原文到现在
  // 内容的净差；不知道（null）就把每次改动的增删相加。第一步是一段已知原文
  // 和新文的编辑时，记的是那一段的原文（见 baselineIsFragment）
  baseline: string | null
  // baseline / content 只是文件里的一段（第一步编辑的原文和新文），不是全文：
  // 之后能套进这段的编辑照样算净差，整篇写入就不能拿来和这段比了
  baselineIsFragment: boolean
  // 这一轮改过它几次
  ops: number
}

/** 一个文件这一轮还没改过时的累计。 */
function emptyFileLineState(): FileLineState {
  return {
    additions: 0,
    deletions: 0,
    created: false,
    content: null,
    baseline: null,
    baselineIsFragment: false,
    ops: 0,
  }
}

/**
 * 从整篇覆盖的补丁和写入后的全文反推文件原来的全文。补丁只带改动附近的几行，
 * 块与块之间、第一块之前、最后一块之后没变的行从写入的内容里取；补丁新的
 * 一边和写入的内容对不上、块头读不出来时返回 null。
 */
export function overwriteBaseline(
  patch: string,
  written: string
): string | null {
  const newLines = splitNormalizedLines(written)
  const old: string[] = []
  // 写入后的内容里已经对过的行数
  let cursor = 0
  let inHunk = false
  let sawHunk = false
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!m) return null
      // 新文件一边的起始行；只有 0 行时块头写的是前一行
      const count = m[2] === undefined ? 1 : Number(m[2])
      const start = count === 0 ? Number(m[1]) : Number(m[1]) - 1
      if (start < cursor || start > newLines.length) return null
      old.push(...newLines.slice(cursor, start))
      cursor = start
      inHunk = true
      sawHunk = true
      continue
    }
    if (!inHunk) continue
    if (line.startsWith("\\")) continue
    if (line.startsWith("-")) {
      old.push(line.slice(1))
    } else if (line.startsWith("+")) {
      if (newLines[cursor] !== line.slice(1)) return null
      cursor++
    } else if (line.startsWith(" ") || line === "") {
      if (newLines[cursor] !== line.slice(1)) return null
      old.push(line.slice(1))
      cursor++
    } else {
      return null
    }
  }
  if (!sawHunk) return null
  old.push(...newLines.slice(cursor))
  return old.length > 0 ? `${old.join("\n")}\n` : ""
}

/**
 * 把一次操作记到文件的累计上。新建（write 整篇写入、补丁 Add File）是把整个
 * 文件写成这次的内容：之前的增删都被覆盖，从这次写入的行数重新算起。新建过
 * 的文件之后再改，记的是文件现在有几行（新文件卡片显示的就是它）：能套到已知
 * 内容上的编辑照着改一遍再数，套不上的按换行符 / 补丁的净增减算。原有文件
 * 第一次被整篇覆盖、能反推出原文时，之后都按原文到现在内容的净差算；有一步
 * 套不上就退回把每次的增删相加。
 *
 * overwritePatch 是 write 覆盖原有文件时工具报的补丁（见 writeOverwritePatch）。
 */
function applyFileOp(
  acc: FileLineState,
  toolName: string,
  op: FileOpDescriptor,
  diff: DiffStat | null,
  overwritePatch: string | null = null
): void {
  const overwritesExisting = overwritePatch !== null
  const firstOp = acc.ops === 0
  acc.ops++
  // 覆盖的是原来就有的文件（不是这次回复里新建的）：算一次修改，diff 是工具
  // 报的补丁的增删；这次回复里新建过的，覆盖了还是新文件，按新内容重新算
  const createsFile =
    (toolName === "write" || op.created !== null) &&
    !(overwritesExisting && !acc.created)
  if (createsFile) {
    acc.created = true
    acc.baseline = null
    acc.baselineIsFragment = false
    acc.content = op.created
    acc.additions =
      op.created !== null ? countLines(op.created) : (diff?.additions ?? 0)
    acc.deletions = 0
  } else if (acc.created) {
    const edited =
      acc.content === null
        ? null
        : op.edits
          ? applyTextEdits(acc.content, op.edits)
          : op.patchHunks
            ? applyPatchHunks(acc.content, op.patchHunks)
            : null
    if (edited !== null) {
      acc.additions = countLines(edited)
    } else {
      const delta = op.edits
        ? textEditsLineDelta(op.edits)
        : (diff?.additions ?? 0) - (diff?.deletions ?? 0)
      acc.additions = Math.max(0, acc.additions + delta)
    }
    acc.content = edited
  } else {
    if (overwritePatch !== null && firstOp && op.created !== null) {
      acc.baseline = overwriteBaseline(overwritePatch, op.created)
    }
    const firstEdit = op.edits?.length === 1 ? op.edits[0] : null
    if (
      firstOp &&
      firstEdit &&
      firstEdit.oldText &&
      !firstEdit.replaceAll &&
      toolName !== "write" &&
      op.created === null
    ) {
      // 第一步是一段已知原文和新文的编辑（实时跑完的 Write 覆盖也是这个样子：
      // 原文是整篇旧文件）：记下这一段，之后的编辑落在这段里时按这段的净差
      // 算，就是整个文件的净差。这一步本身的增删照旧用工具报的
      acc.baseline = firstEdit.oldText
      acc.baselineIsFragment = true
      acc.content = firstEdit.newText
      acc.additions = diff?.additions ?? 0
      acc.deletions = diff?.deletions ?? 0
      return
    }
    let next: string | null = null
    if (acc.baseline !== null) {
      if (toolName === "write" || op.created !== null) {
        // 整篇写入只能和原文全文比，只知道一段时套不上
        next = acc.baselineIsFragment ? null : op.created
      } else if (acc.content !== null) {
        // 全文替换（replace_all）会改到那一段以外的地方，只知道一段时套上去
        // 会少算，退回相加
        next = op.edits
          ? acc.baselineIsFragment && op.edits.some((edit) => edit.replaceAll)
            ? null
            : applyTextEdits(acc.content, op.edits)
          : op.patchHunks && !acc.baselineIsFragment
            ? applyPatchHunks(acc.content, op.patchHunks)
            : null
      }
    }
    if (acc.baseline !== null && next !== null) {
      const net = estimateChangedLineStats(acc.baseline, next)
      acc.additions = net.additions
      acc.deletions = net.deletions
      acc.content = next
    } else {
      // 不知道原文或套不上：从这里起照旧相加
      acc.baseline = null
      acc.baselineIsFragment = false
      acc.content = null
      acc.additions += diff?.additions ?? 0
      acc.deletions += diff?.deletions ?? 0
    }
  }
}

function extractUserMessage(turn: MessageTurn): string {
  for (const block of turn.blocks) {
    if (block.type === "text" && block.text) {
      const text = block.text.trim()
      if (text.length > 80) return `${text.slice(0, 77)}...`
      return text
    }
  }

  return "User message"
}

/** One file written by one of a turn's tool calls, before it joins a group. */
interface TurnFileChange {
  /** The group-independent part of `FileChangeStat.id`. */
  idPrefix: string
  path: string
  additions: number
  deletions: number
  diff: string | null
  /** 归一化后的工具名和这次对文件做了什么，分组时按回复卡片的算法累计行数 */
  toolName: string
  op: FileOpDescriptor
  /** write 覆盖已经存在的文件时工具报的补丁（见 writeOverwritePatch） */
  overwritePatch: string | null
}

/**
 * Per-turn-object memo of `turnFileChanges`. Parsing a tool call's input and
 * building its diff is the expensive part of grouping, and the message
 * navigator regroups the whole conversation (history above the loaded window
 * included) on every streaming update while it is open. Keyed by identity,
 * which is sound because a turn is never edited in place: every update
 * (metadata backfill, background-task settlement, a refetch) replaces the
 * turn object, and the streaming turn is rebuilt per batch.
 */
const turnFileChangesCache = new WeakMap<MessageTurn, TurnFileChange[]>()

function turnFileChanges(turn: MessageTurn): TurnFileChange[] {
  const cached = turnFileChangesCache.get(turn)
  if (cached) return cached

  const changes: TurnFileChange[] = []
  // 和回复下方的「改动文件」一样，失败或被拒的写入没改到文件，不算进行数
  const erroredToolUseIds = collectErroredToolUseIds([turn])
  for (const [index, block] of turn.blocks.entries()) {
    if (block.type !== "tool_use") continue

    const normalized = normalizeToolName(block.tool_name)
    if (!WRITE_OPS.has(normalized)) continue
    if (writeDidNotLand(block, turn.blocks[index + 1], erroredToolUseIds)) {
      continue
    }

    const filePaths = extractFilePaths(block.input_preview)
    if (filePaths.length === 0) continue

    for (const [fileIndex, filePath] of filePaths.entries()) {
      const normalizedPath = normalizePath(filePath)
      const toolOutput = findToolResultOutput(turn.blocks, block.tool_use_id)
      const overwrite =
        normalized === "write" ? writeOverwritePatch(toolOutput) : null
      const diff = overwrite
        ? countDiffLines(overwrite)
        : computeLineDiff(normalized, block.input_preview, normalizedPath)
      const diffChunk = buildDiffChunk(
        normalized,
        block.input_preview,
        normalizedPath,
        toolOutput
      )

      changes.push({
        idPrefix: `${turn.id}:${block.tool_use_id ?? "tool"}:${fileIndex}`,
        path: normalizedPath,
        additions: diff?.additions ?? 0,
        deletions: diff?.deletions ?? 0,
        diff: diffChunk?.trim() ? diffChunk.trim() : null,
        toolName: normalized,
        op: describeFileOp(normalized, block.input_preview, normalizedPath),
        overwritePatch: overwrite,
      })
    }
  }
  turnFileChangesCache.set(turn, changes)
  return changes
}

/**
 * Parses the file changes of `turns` into `turnFileChanges`' cache ahead of a
 * grouping, a slice of about `sliceMs` at a time with the main thread let go
 * in between: the history above a long conversation's loaded window (the
 * message navigator's outline) can hold thousands of edits, and parsing them
 * where the navigator groups them — in a render — freezes the page for as
 * long. `done` runs once every turn is parsed; at once when the first slice
 * gets through them all.
 */
export function warmTurnFileChanges(
  turns: readonly MessageTurn[],
  done: () => void,
  sliceMs = 8
): void {
  let index = 0
  const slice = () => {
    const until = performance.now() + sliceMs
    while (index < turns.length) {
      const turn = turns[index++]
      if (turn.role === "assistant") {
        try {
          turnFileChanges(turn)
        } catch {
          // Left to the grouping, which meets it where it always has.
        }
      }
      if (index < turns.length && performance.now() >= until) {
        setTimeout(slice, 0)
        return
      }
    }
    done()
  }
  slice()
}

/**
 * Group the files each user message led to: one group per user turn, holding
 * the edit/write/apply_patch changes of the assistant turns that follow it.
 *
 * The message navigator also runs this over the backend's outline of the
 * history above the loaded window (`nav_outline_turns` in
 * `src-tauri/src/commands/turn_window.rs`), which keeps only what this reads.
 * Reading more of a turn here means keeping more of it there; the shared
 * vector in `src-tauri/tests/fixtures/nav_outline_vector.json` fails both
 * sides' tests until they agree again.
 */
export function extractSessionFilesGrouped(
  turns: readonly MessageTurn[],
  opts: { includeEmpty?: boolean } = {}
): UserMessageGroup[] {
  const { includeEmpty = false } = opts
  const groups: UserMessageGroup[] = []
  let currentUserTurn: MessageTurn | null = null
  let currentFiles: FileChangeStat[] = []
  // 这一组里每个文件的累计和它的各条记录：新建过的文件按现在的行数算，
  // 整个数记在最近一条上、之前几条清零，各条相加和回复卡片对得上
  let currentByPath = new Map<
    string,
    { state: FileLineState; entries: FileChangeStat[] }
  >()

  const flushGroup = () => {
    if (!currentUserTurn) return
    // The message navigator needs a slot for every user turn (even ones with
    // no edits); the sidebar-style callers keep the default that drops empties.
    if (currentFiles.length === 0 && !includeEmpty) return

    groups.push({
      userTurnId: currentUserTurn.id,
      userMessage: extractUserMessage(currentUserTurn),
      timestamp: currentUserTurn.timestamp,
      files: currentFiles,
    })
  }

  for (const turn of turns) {
    if (turn.role === "user") {
      flushGroup()
      currentUserTurn = turn
      currentFiles = []
      currentByPath = new Map()
      continue
    }

    if (turn.role !== "assistant") continue

    for (const change of turnFileChanges(turn)) {
      const entry: FileChangeStat = {
        id: `${change.idPrefix}:${currentFiles.length}`,
        path: change.path,
        additions: change.additions,
        deletions: change.deletions,
        diff: change.diff,
      }
      currentFiles.push(entry)

      let file = currentByPath.get(change.path)
      if (!file) {
        file = {
          state: emptyFileLineState(),
          entries: [],
        }
        currentByPath.set(change.path, file)
      }
      file.entries.push(entry)
      applyFileOp(
        file.state,
        change.toolName,
        change.op,
        { additions: change.additions, deletions: change.deletions },
        change.overwritePatch
      )
      if (file.state.created) {
        for (const earlier of file.entries) {
          earlier.additions = 0
          earlier.deletions = 0
        }
        entry.additions = file.state.additions
      } else if (file.state.baseline !== null) {
        // 按原文算净差的：整个数同样记在最近一条上
        for (const earlier of file.entries) {
          earlier.additions = 0
          earlier.deletions = 0
        }
        entry.additions = file.state.additions
        entry.deletions = file.state.deletions
      }
    }
  }

  flushGroup()
  return groups
}

/** The ids of the tool calls in `turns` whose result is an error. */
function collectErroredToolUseIds(turns: readonly MessageTurn[]): Set<string> {
  const ids = new Set<string>()
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.type === "tool_result" && block.is_error && block.tool_use_id) {
        ids.add(block.tool_use_id)
      }
    }
  }
  return ids
}

/**
 * The part of `writeDidNotLand` that the tool call itself carries: its ACP
 * status is `failed` (a rejected permission request ends the call as failed
 * too), or a detail load stamped a rejection on it (`meta["codeg.approval"]`).
 * Shared with the live turn's "nF +x/-y" figures (`live-turn-stats.tsx`),
 * whose live tool calls have the same two fields and no `tool_result` blocks.
 */
export function toolCallFailedOrRejected(call: {
  status?: string | null
  meta?: Record<string, unknown> | null
}): boolean {
  if (call.status === "failed") return true
  return approvalFromMeta(call.meta)?.decision === "rejected"
}

/**
 * Whether a write-type tool call is known NOT to have changed its file: the
 * user turned its permission request down, or it ran and failed. Either way
 * the agent's proposed content never reached the disk, so listing it as a
 * change (a "new file" that does not exist) is wrong.
 *
 * The signals, any one of which settles it:
 *  - the call's ACP status is `failed` (live and just-promoted turns; a
 *    rejected permission request ends the call as failed too);
 *  - a reopened conversation's detail load stamped a rejection on the call
 *    (`meta["codeg.approval"]`);
 *  - its `tool_result` is an error: matched by id anywhere in the reply, or,
 *    for an id-less pair, the result right after the call (the pairing the
 *    message adapter uses).
 *
 * A call with no result (still running, or a transcript that records none)
 * is not known to have failed and keeps counting, as it always has.
 */
function writeDidNotLand(
  block: Extract<ContentBlock, { type: "tool_use" }>,
  nextBlock: ContentBlock | undefined,
  erroredToolUseIds: ReadonlySet<string>
): boolean {
  if (toolCallFailedOrRejected(block)) return true
  if (block.tool_use_id) return erroredToolUseIds.has(block.tool_use_id)
  return (
    nextBlock?.type === "tool_result" &&
    !nextBlock.tool_use_id &&
    nextBlock.is_error
  )
}

/**
 * Aggregate an assistant reply's write operations into ONE `FileChangeStat`
 * per file path. Unlike `extractSessionFilesGrouped` (which groups by user
 * turn), this collects every edit/write/apply_patch across the supplied turns,
 * summing line counts (a write restarts its file's count — it replaces the
 * whole file) and concatenating diff chunks per file — the shape the
 * per-reply "artifacts" card needs. Pass only the raw turns that compose a
 * single reply (the assistant sub-turns merged into one visual reply).
 *
 * Only writes that went through count: a call the user turned down or that
 * failed changed nothing on disk (see `writeDidNotLand`).
 */
export function extractReplyFileChanges(
  turns: MessageTurn[]
): FileChangeStat[] {
  interface Acc extends FileLineState {
    path: string
    diffs: string[]
  }
  const byPath = new Map<string, Acc>()
  const order: string[] = []
  const erroredToolUseIds = collectErroredToolUseIds(turns)

  for (const turn of turns) {
    if (turn.role !== "assistant") continue

    for (const [index, block] of turn.blocks.entries()) {
      if (block.type !== "tool_use") continue

      const normalized = normalizeToolName(block.tool_name)
      if (!WRITE_OPS.has(normalized)) continue
      if (writeDidNotLand(block, turn.blocks[index + 1], erroredToolUseIds)) {
        continue
      }

      const filePaths = extractFilePaths(block.input_preview)
      if (filePaths.length === 0) continue

      const toolOutput = findToolResultOutput(turn.blocks, block.tool_use_id)
      const overwrite =
        normalized === "write" ? writeOverwritePatch(toolOutput) : null

      for (const filePath of filePaths) {
        const normalizedPath = normalizePath(filePath)
        const diff = overwrite
          ? countDiffLines(overwrite)
          : computeLineDiff(normalized, block.input_preview, normalizedPath)
        const diffChunk = buildDiffChunk(
          normalized,
          block.input_preview,
          normalizedPath,
          toolOutput
        )

        let acc = byPath.get(normalizedPath)
        if (!acc) {
          acc = {
            ...emptyFileLineState(),
            path: normalizedPath,
            diffs: [],
          }
          byPath.set(normalizedPath, acc)
          order.push(normalizedPath)
        }
        const op = describeFileOp(
          normalized,
          block.input_preview,
          normalizedPath
        )
        applyFileOp(acc, normalized, op, diff, overwrite)
        if (diffChunk?.trim()) acc.diffs.push(diffChunk.trim())
      }
    }
  }

  return order.map((path, index) => {
    const acc = byPath.get(path)!
    return {
      id: `reply-file:${index}:${path}`,
      path: acc.path,
      additions: acc.additions,
      deletions: acc.deletions,
      diff: acc.diffs.length > 0 ? acc.diffs.join("\n\n") : null,
    }
  })
}

/**
 * Build a unified-diff string for a specific file within a user-message group.
 * Scans from `userTurnId` forward through assistant turns until the next user
 * turn, collecting all edit/write/apply_patch operations on `filePath`.
 */
export function buildSessionFileDiff(
  turns: MessageTurn[],
  userTurnId: string,
  filePath: string
): string {
  let inGroup = false
  const chunks: string[] = []
  const normalizedTargetPath = normalizePath(filePath)

  for (const turn of turns) {
    if (turn.role === "user") {
      if (turn.id === userTurnId) {
        inGroup = true
        continue
      }

      if (inGroup) {
        break
      }

      continue
    }

    if (!inGroup || turn.role !== "assistant") continue

    for (const block of turn.blocks) {
      if (block.type !== "tool_use") continue

      const normalized = normalizeToolName(block.tool_name)
      if (!WRITE_OPS.has(normalized)) continue

      const blockPaths = extractFilePaths(block.input_preview).map(
        normalizePath
      )
      if (!blockPaths.includes(normalizedTargetPath)) continue

      const toolOutput = findToolResultOutput(turn.blocks, block.tool_use_id)
      const chunk = buildDiffChunk(
        normalized,
        block.input_preview,
        normalizedTargetPath,
        toolOutput
      )
      if (chunk && chunk.trim().length > 0) chunks.push(chunk.trim())
    }
  }

  if (chunks.length === 0) {
    return `No diff data available for ${filePath}`
  }

  return chunks.join("\n\n")
}

/**
 * 整篇写入（write）覆盖的是已经存在的文件时，工具结果里带的改动补丁；新建的
 * 文件返回 null。只看工具输入分不出文件原来在不在，靠的是工具自己报的结果：
 * Claude Code 覆盖已有文件时历史里记着按 structuredPatch 重建的补丁（有 @@ 头、
 * 旧文件那一边不是 /dev/null），新建时结果只有一句「File created …」。
 */
export function writeOverwritePatch(toolOutput: string | null): string | null {
  if (!toolOutput) return null
  const firstHunk = toolOutput.search(/^@@ /m)
  if (firstHunk < 0) return null
  // 只看第一个 @@ 头之前的文件头：正文里删掉的「-- /dev/null」也写成
  // 「--- /dev/null」，不能当成新建文件的标记
  const header = toolOutput.slice(0, firstHunk)
  if (/^--- \/dev\/null\s*$/m.test(header)) return null
  return toolOutput.trim()
}

/** Find the tool_result output matching a tool_use_id within the same turn. */
function findToolResultOutput(
  blocks: ContentBlock[],
  toolUseId: string | null
): string | null {
  if (!toolUseId) return null
  for (const block of blocks) {
    if (
      block.type === "tool_result" &&
      block.tool_use_id === toolUseId &&
      block.output_preview &&
      !block.is_error
    ) {
      return block.output_preview
    }
  }
  return null
}

function buildDiffChunk(
  op: string,
  inputPreview: string | null,
  filePath: string,
  toolOutput?: string | null
): string | null {
  if (!inputPreview) return null

  const parsed = parseInputObject(inputPreview)

  if (op === "edit") {
    if (parsed) {
      const changes = findObjectFieldDeep(parsed, "changes")
      const changeValue = changes
        ? pickValueByNormalizedPath(changes, filePath)
        : undefined
      const changeValues = collectEditChangeValues(changeValue)

      if (changeValues.length > 0) {
        const chunks = changeValues
          .map((change) => buildChunkFromEditChange(filePath, change))
          .filter((chunk): chunk is string => Boolean(chunk?.trim()))
        if (chunks.length > 0) return chunks.join("\n\n")
      }
    }

    // Prefer tool output if backend injected a real diff with line numbers
    if (toolOutput && /^@@ /m.test(toolOutput)) {
      return toolOutput.trim()
    }

    if (!parsed) return null

    const oldStr =
      typeof parsed.old_string === "string" ? parsed.old_string : ""
    const newStr =
      typeof parsed.new_string === "string" ? parsed.new_string : ""

    const startLine =
      typeof parsed._start_line === "number" ? parsed._start_line : 0
    const changeStartLine =
      parsed.replace_all !== true &&
      typeof parsed._change_start_line === "number"
        ? parsed._change_start_line
        : undefined
    const diff = buildUnifiedDiff(
      filePath,
      oldStr,
      newStr,
      startLine,
      changeStartLine
    )
    if (!diff) return null
    if (startLine <= 1) return diff
    return diff.replace(
      /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@/gm,
      (_, _o, oc, _n, nc) => `@@ -${startLine},${oc} +${startLine},${nc} @@`
    )
  }

  if (op === "write") {
    // 覆盖已有文件：用工具报的改动补丁，显示成修改而不是整篇新增
    const overwrite = writeOverwritePatch(toolOutput ?? null)
    if (overwrite) return overwrite

    if (!parsed) return null

    const content = typeof parsed.content === "string" ? parsed.content : ""
    if (!content) return null

    // 结尾的换行不另算一行，和行数统计同一种数法
    const newLines = splitNormalizedLines(content)
    const lines: string[] = [
      "--- /dev/null",
      `+++ b/${filePath}`,
      `@@ -0,0 +1,${newLines.length} @@`,
    ]

    for (const line of newLines) lines.push(`+${line}`)

    return lines.join("\n")
  }

  if (op === "apply_patch") {
    // See computeLineDiff: edit-shaped synthesized payloads must build their
    // diff via the `edit` logic (keyed per path), so a nested `diff` field
    // isn't treated as the whole patch and misattributed across files.
    if (isEditShapedInput(parsed)) {
      return buildDiffChunk("edit", inputPreview, filePath, toolOutput)
    }

    const patchText = extractPatchTextFromInputPreview(inputPreview)
    if (!patchText) {
      return buildDiffChunk("edit", inputPreview, filePath, toolOutput)
    }

    const applyPatchSections = parseApplyPatchSections(patchText)
    if (applyPatchSections.has(filePath)) {
      return applyPatchSections.get(filePath)?.chunk ?? null
    }

    const unifiedDiffSections = parseUnifiedDiffSections(patchText)
    if (unifiedDiffSections.has(filePath)) {
      return unifiedDiffSections.get(filePath)?.chunk ?? null
    }

    return patchText
  }

  return null
}

export function extractSessionFiles(turns: MessageTurn[]): SessionFileChange[] {
  const fileMap = new Map<string, Set<FileOperation>>()

  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.type !== "tool_use") continue

      const normalized = normalizeToolName(block.tool_name)
      if (!FILE_OPS.has(normalized)) continue

      const filePaths = extractFilePaths(block.input_preview)
      if (filePaths.length === 0) continue

      for (const filePath of filePaths) {
        if (!fileMap.has(filePath)) {
          fileMap.set(filePath, new Set())
        }

        fileMap.get(filePath)?.add(normalized as FileOperation)
      }
    }
  }

  return Array.from(fileMap.entries()).map(([path, operations]) => ({
    path,
    operations: Array.from(operations),
  }))
}
