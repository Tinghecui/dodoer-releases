"use client"

import { useCallback, useRef, useState } from "react"

import { useLatestCall } from "@/hooks/use-latest-call"
import { useUnsaved, type Unsaved } from "@/hooks/use-unsaved"
import { customReadSkill, customSaveSkill } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { isLibrarySkill, type MySkill } from "@/lib/my-skills"
import { readOwnSkill, saveOwnSkill } from "@/lib/own-skills"
import { parseSkillFailure } from "@/lib/skill-link-errors"
import type { SaveAnyway } from "@/lib/types"

async function readSkill(skill: MySkill): Promise<string> {
  return isLibrarySkill(skill)
    ? customReadSkill(skill.id)
    : readOwnSkill(skill.places[0])
}

async function writeSkill(
  skill: MySkill,
  save: { content: string; opened: string; anyway?: SaveAnyway }
): Promise<void> {
  if (isLibrarySkill(skill)) {
    await customSaveSkill({ id: skill.id, ...save })
  } else {
    await saveOwnSkill(skill.places[0], { layout: skill.layout, ...save })
  }
}

/** 没存上的时候：`gone` 是那一份不在了，`asking` 是要先问一声（`editor.asking`） */
export type SaveResult = "saved" | "asking" | "gone" | "failed"

/**
 * 正在问开着的这一个：要不要丢掉改动；别处改过了、内容是空的，要不要还这么存。
 * `anyway` 是这一次保存前面已经答应过的，答应了再加上这一项重存。
 */
export type EditorQuestion =
  | { kind: "reset" }
  | { kind: keyof SaveAnyway; anyway: SaveAnyway }

const isBlank = (text: string) => text.trim() === ""

/**
 * 还没存完的，按技能；`done` 告诉存上没有。整页共用：切走标签再回来，编辑器是新的
 * 一个，那次存还在路上。`forced` 是答应过盖掉别处改的：后端不再比原文，多晚到都照写。
 */
const writing = new Map<string, { done: Promise<boolean>; forced: boolean }>()

/** 这一个正在存的话，等它有了结果，告诉存上没有；没在存就没有 */
export const pendingSave = (key: string) => writing.get(key)?.done

/**
 * 打开时等上一次存完，最多等这么久。到点先读：读到旧的，再存时后台会拦下来。
 * `forced` 的拦不住，要等到有结果。
 */
const WAIT_FOR_SAVE_MS = 5000
const elapsed = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms))
const lastSave = (key: string): Promise<unknown> => {
  const last = writing.get(key)
  if (last?.forced) return last.done
  return Promise.race([last?.done, elapsed(WAIT_FOR_SAVE_MS)])
}

export interface SkillEditor extends Pick<
  Unsaved,
  "leave" | "leaving" | "leaveWanted"
> {
  /** 正开着哪一个，打开那一刻的样子 */
  skill: MySkill | null
  content: string
  setContent: (content: string) => void
  editing: boolean
  setEditing: (editing: boolean) => void
  loading: boolean
  loadError: string | null
  /** 内容读出来了；没读出来时编辑框里的空不是它的内容，不能存 */
  ready: boolean
  saving: boolean
  saveError: string | null
  /** 刚存过、还没有新的改动 */
  saved: boolean
  dirty: boolean
  open: (skill: MySkill, mode?: "view" | "edit") => void
  /** 回到磁盘上现在的样子 */
  reset: (skill: MySkill) => void
  /** `anyway`：问过、用户答应了的。没答应的先问，什么都不写 */
  save: (skill: MySkill, anyway?: SaveAnyway) => Promise<SaveResult>
  close: () => void
  /** 这几个从磁盘上删掉了：开着的是其中一个就关掉 */
  closeDeleted: (keys: ReadonlySet<string>) => void
  asking: EditorQuestion | null
  askReset: () => void
  confirmLeave: () => void
  /** 不问了：接着编辑 */
  cancelAsk: () => void
}

/** 右边（手机上是抽屉里）开着的那个技能：内容、改没改过、离开前问一声 */
export function useSkillEditor(): SkillEditor {
  const [skill, setSkill] = useState<MySkill | null>(null)
  const [content, setContentState] = useState("")
  const [original, setOriginal] = useState("")
  const [editing, setEditing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [asking, setAsking] = useState<EditorQuestion | null>(null)
  const beginRead = useLatestCall()
  // 每打开、关掉一次换一个数。晚到的回音按它认是不是还算这一次的：只看是哪个技能
  // 不够，关掉又打开同一个，内容已经重读过了
  const openingRef = useRef(0)
  const openKeyRef = useRef<string | null>(null)
  const ready = skill !== null && !loading && loadError === null
  const dirty = skill !== null && content !== original
  const {
    leave,
    leaving,
    leaveWanted,
    confirm: confirmLeave,
    cancel: cancelLeave,
  } = useUnsaved(
    dirty,
    useCallback(() => {
      setContentState(original)
      setAsking(null)
    }, [original]),
    { asking: asking !== null, busy: saving || loading }
  )

  const read = useCallback(
    (target: MySkill) => {
      const current = beginRead()
      setLoading(true)
      setLoadError(null)
      setSaveError(null)
      setSaved(false)
      // 这一个还在存（存着的时候关掉又打开）：等它存完再读，不然读到的是旧的
      lastSave(target.key)
        .then(() => readSkill(target))
        .then((text) => {
          if (!current()) return
          setContentState(text)
          setOriginal(text)
        })
        .catch((err: unknown) => {
          if (current()) setLoadError(toErrorMessage(err))
        })
        .finally(() => {
          if (current()) setLoading(false)
        })
    },
    [beginRead]
  )

  const open = useCallback(
    (next: MySkill, mode: "view" | "edit" = "view") => {
      openingRef.current += 1
      openKeyRef.current = next.key
      setSkill(next)
      setSaving(false)
      cancelLeave()
      setAsking(null)
      setContentState("")
      setOriginal("")
      setEditing(mode === "edit" && next.kind !== "bundled")
      read(next)
    },
    [cancelLeave, read]
  )

  const close = useCallback(() => {
    // 还在路上的读取作废
    beginRead()
    openingRef.current += 1
    openKeyRef.current = null
    setSkill(null)
    setSaving(false)
    cancelLeave()
    setAsking(null)
    setContentState("")
    setOriginal("")
    setEditing(false)
    setLoading(false)
    setLoadError(null)
    setSaveError(null)
    setSaved(false)
  }, [beginRead, cancelLeave])

  const closeDeleted = useCallback(
    (keys: ReadonlySet<string>) => {
      const key = openKeyRef.current
      if (key !== null && keys.has(key)) close()
    },
    [close]
  )

  const setContent = useCallback((next: string) => {
    setContentState(next)
    setSaved(false)
    setSaveError(null)
  }, [])

  const save = useCallback(
    async (target: MySkill, anyway: SaveAnyway = {}): Promise<SaveResult> => {
      if (!ready) return "failed"
      const written = content
      if (isBlank(written) && !isBlank(original) && !anyway.empty) {
        setAsking({ kind: "empty", anyway })
        return "asking"
      }
      const opening = openingRef.current
      const stillOpen = () => openingRef.current === opening
      setSaving(true)
      setSaveError(null)
      const write = writeSkill(target, {
        content: written,
        opened: original,
        ...(anyway.changed || anyway.empty ? { anyway } : {}),
      })
      const mine = {
        done: write.then(
          () => true,
          () => false
        ),
        forced: anyway.changed === true,
      }
      writing.set(target.key, mine)
      try {
        await write
        if (stillOpen()) {
          setOriginal(written)
          setSaved(true)
        }
        return "saved"
      } catch (err) {
        const message = toErrorMessage(err)
        const { kind } = parseSkillFailure(message)
        if (kind === "changed" || kind === "empty") {
          if (stillOpen()) setAsking({ kind, anyway })
          return "asking"
        }
        if (stillOpen()) setSaveError(message)
        return kind === "gone" ? kind : "failed"
      } finally {
        if (stillOpen()) setSaving(false)
        if (writing.get(target.key) === mine) writing.delete(target.key)
      }
    },
    [ready, content, original]
  )

  const askReset = useCallback(() => setAsking({ kind: "reset" }), [])
  // 只收正看着的那一句，排在后面的接着问
  const cancelAsk = useCallback(() => {
    if (leaving) cancelLeave()
    else setAsking(null)
  }, [cancelLeave, leaving])

  return {
    skill,
    content,
    setContent,
    editing,
    setEditing,
    loading,
    loadError,
    ready,
    saving,
    saveError,
    saved,
    dirty,
    open,
    reset: read,
    save,
    close,
    closeDeleted,
    asking,
    askReset,
    leave,
    leaving,
    leaveWanted,
    confirmLeave,
    cancelAsk,
  }
}
