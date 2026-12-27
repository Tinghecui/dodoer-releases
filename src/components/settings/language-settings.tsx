"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { Languages } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useAppI18n } from "@/components/i18n-provider"
import { ScopeMark } from "@/components/settings/scope-mark"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { updateSystemLanguageSettings } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { APP_LOCALES } from "@/lib/i18n"
import type { AppLocale } from "@/lib/types"

const APP_LANGUAGE_VALUES = APP_LOCALES

type LanguageSelectValue = "system" | AppLocale

function isAppLocale(value: string): value is AppLocale {
  return APP_LANGUAGE_VALUES.includes(value as AppLocale)
}

/** 「语言」：在「外观」页最上面，原来在「系统」。 */
export function LanguageSettingsSection() {
  const t = useTranslations("SystemSettings")
  const tLanguage = useTranslations("Language")
  const { languageSettings, languageSettingsLoaded, setLanguageSettings } =
    useAppI18n()
  const [savingLanguage, setSavingLanguage] = useState(false)
  const [appLanguage, setAppLanguage] = useState<LanguageSelectValue>(
    languageSettings.mode === "system" ? "system" : languageSettings.language
  )

  useEffect(() => {
    setAppLanguage(
      languageSettings.mode === "system" ? "system" : languageSettings.language
    )
  }, [languageSettings])

  const languageLabels = useMemo(
    () => ({
      en: tLanguage("english"),
      zh_cn: tLanguage("simplifiedChinese"),
      zh_tw: tLanguage("traditionalChinese"),
      ja: tLanguage("japanese"),
      ko: tLanguage("korean"),
      es: tLanguage("spanish"),
      de: tLanguage("german"),
      fr: tLanguage("french"),
      pt: tLanguage("portuguese"),
      ar: tLanguage("arabic"),
    }),
    [tLanguage]
  )

  const saveLanguage = useCallback(
    async (lang: LanguageSelectValue) => {
      setSavingLanguage(true)

      try {
        const next = await updateSystemLanguageSettings({
          mode: lang === "system" ? "system" : "manual",
          language: lang === "system" ? languageSettings.language : lang,
        })

        setLanguageSettings(next)
      } catch (err) {
        const message = toErrorMessage(err)
        toast.error(t("languageSaveFailed", { message }))
      } finally {
        setSavingLanguage(false)
      }
    },
    [languageSettings.language, setLanguageSettings, t]
  )

  return (
    <section className="rounded-xl border bg-card p-4 space-y-4">
      <div className="flex items-center gap-2">
        <Languages className="h-4 w-4 text-muted-foreground" />
        <h2 className="text-sm font-semibold">{t("languageTitle")}</h2>
        <ScopeMark kind="account" className="ms-auto" />
      </div>

      <p className="text-xs text-muted-foreground leading-5">
        {t("languageDescription")}
      </p>

      <div className="space-y-2">
        <label className="text-xs font-medium text-muted-foreground">
          {t("appLanguage")}
        </label>
        <Select
          value={appLanguage}
          onValueChange={(value) => {
            let nextLang: LanguageSelectValue
            if (value === "system") {
              nextLang = "system"
            } else if (isAppLocale(value)) {
              nextLang = value
            } else {
              return
            }
            setAppLanguage(nextLang)
            saveLanguage(nextLang)
          }}
          disabled={savingLanguage || !languageSettingsLoaded}
        >
          <SelectTrigger className="w-full sm:w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start">
            <SelectItem value="system">{tLanguage("followSystem")}</SelectItem>
            <SelectItem value="en">{languageLabels.en}</SelectItem>
            <SelectItem value="zh_cn">{languageLabels.zh_cn}</SelectItem>
            <SelectItem value="zh_tw">{languageLabels.zh_tw}</SelectItem>
            <SelectItem value="ja">{languageLabels.ja}</SelectItem>
            <SelectItem value="ko">{languageLabels.ko}</SelectItem>
            <SelectItem value="es">{languageLabels.es}</SelectItem>
            <SelectItem value="de">{languageLabels.de}</SelectItem>
            <SelectItem value="fr">{languageLabels.fr}</SelectItem>
            <SelectItem value="pt">{languageLabels.pt}</SelectItem>
            <SelectItem value="ar">{languageLabels.ar}</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </section>
  )
}
