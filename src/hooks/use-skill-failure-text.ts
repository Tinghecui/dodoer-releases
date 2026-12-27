"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"

import { parseSkillFailure } from "@/lib/skill-link-errors"

type RawFailure = string | null | undefined

/** 把后端说的失败原因换成界面上的话；认不出的照原话 */
export function useSkillFailureText(): (raw: RawFailure) => string {
  const t = useTranslations("SkillsPage")
  return useCallback(
    (raw) => {
      const { kind, path, text } = parseSkillFailure(raw)
      if ((kind === "readDenied" || kind === "unreadable") && path) {
        return t("failures.at", { reason: t(`failures.${kind}`), path })
      }
      if (kind) return t(`failures.${kind}`)
      return text || t("failures.unknown")
    },
    [t]
  )
}

/** 一批里好几个没成：一行一个原因，换成界面上的话以后一样的只写一次 */
export function useSkillFailureLines(): (raws: RawFailure[]) => string {
  const failureText = useSkillFailureText()
  return useCallback(
    (raws) => [...new Set(raws.map((raw) => failureText(raw)))].join("\n"),
    [failureText]
  )
}
