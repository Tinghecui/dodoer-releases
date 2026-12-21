"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { NextIntlClientProvider, type AbstractIntlMessages } from "next-intl"
import { Direction } from "radix-ui"
import { getFallbackMessages, getMessagesForLocale } from "@/i18n/messages"
import {
  DEFAULT_LANGUAGE_SETTINGS,
  fromIntlLocale,
  getSystemLocaleCandidates,
  LANGUAGE_COOKIE_KEY,
  LANGUAGE_MODE_COOKIE_KEY,
  LANGUAGE_SETTINGS_STORAGE_KEY,
  normalizeLanguageSettings,
  readStoredLanguageSettings,
  resolveAppLocale,
  toIntlLocale,
  type IntlLocale,
} from "@/lib/i18n"
import { getSystemLanguageSettings } from "@/lib/api"
import { onTransportReady } from "@/lib/platform"
import { disposeTauriListener } from "@/lib/tauri-listener"
import { isDesktop } from "@/lib/transport"
import { AppBootLoading } from "@/components/layout/app-boot-loading"
import type { AppLocale, SystemLanguageSettings } from "@/lib/types"

interface AppI18nContextValue {
  appLocale: AppLocale
  languageSettings: SystemLanguageSettings
  languageSettingsLoaded: boolean
  setLanguageSettings: (settings: SystemLanguageSettings) => void
}

const AppI18nContext = createContext<AppI18nContextValue | null>(null)
const LANGUAGE_SETTINGS_UPDATED_EVENT = "app://language-settings-updated"
// 加载画面等语言设置、语言包各自最多等这么久（#2235）：网络正常时几百毫秒内就完，
// 超过多半是连不上服务器，再等只是让人对着转圈。
const BOOT_WAIT_MS = 3000

function subscribeSystemLocale(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {}

  window.addEventListener("languagechange", onStoreChange)
  return () => {
    window.removeEventListener("languagechange", onStoreChange)
  }
}

function getSystemLocaleSnapshot(): string {
  return getSystemLocaleCandidates().join("|")
}

function getSystemLocaleServerSnapshot(): string {
  return ""
}

function persistLanguageSettings(settings: SystemLanguageSettings) {
  if (typeof window === "undefined") return

  try {
    window.localStorage.setItem(
      LANGUAGE_SETTINGS_STORAGE_KEY,
      JSON.stringify(settings)
    )
  } catch {
    // Ignore write failures (e.g. disabled storage).
  }
}

function persistLanguageCookies(
  settings: SystemLanguageSettings,
  appLocale: AppLocale
) {
  if (typeof document === "undefined") return

  const maxAge = 60 * 60 * 24 * 365
  document.cookie = `${LANGUAGE_MODE_COOKIE_KEY}=${settings.mode}; Path=/; Max-Age=${maxAge}; SameSite=Lax`
  document.cookie = `${LANGUAGE_COOKIE_KEY}=${toIntlLocale(appLocale)}; Path=/; Max-Age=${maxAge}; SameSite=Lax`
}

export function useAppI18n() {
  const context = useContext(AppI18nContext)
  if (!context) {
    throw new Error("useAppI18n must be used within AppI18nProvider")
  }
  return context
}

interface AppI18nProviderProps {
  children: React.ReactNode
  initialLocale?: IntlLocale
  initialMessages?: AbstractIntlMessages
}

export function AppI18nProvider({
  children,
  initialLocale = "en",
  initialMessages,
}: AppI18nProviderProps) {
  const initialAppLocale = fromIntlLocale(initialLocale)
  const [languageSettings, setLanguageSettingsState] =
    useState<SystemLanguageSettings>({
      mode: "manual",
      language: initialAppLocale,
    })
  const [languageSettingsLoaded, setLanguageSettingsLoaded] = useState(false)
  // 加载画面不用再等语言设置了：本机存过、后端有了结果、或等满 BOOT_WAIT_MS
  const [settingsBootReady, setSettingsBootReady] = useState(false)
  const [messages, setMessages] = useState<AbstractIntlMessages>(
    initialMessages ?? getFallbackMessages()
  )
  const [messagesLocale, setMessagesLocale] = useState<AppLocale>(
    initialMessages ? initialAppLocale : "en"
  )

  const systemLocaleSnapshot = useSyncExternalStore(
    subscribeSystemLocale,
    getSystemLocaleSnapshot,
    getSystemLocaleServerSnapshot
  )
  const systemLocaleCandidates = useMemo(
    () => (systemLocaleSnapshot ? systemLocaleSnapshot.split("|") : []),
    [systemLocaleSnapshot]
  )

  const setLanguageSettings = useCallback(
    (settings: SystemLanguageSettings) => {
      const normalized = normalizeLanguageSettings(settings)
      setLanguageSettingsState(normalized)
      persistLanguageSettings(normalized)
    },
    []
  )

  useEffect(() => {
    if (typeof window === "undefined") return

    const onStorage = (event: StorageEvent) => {
      if (event.key !== LANGUAGE_SETTINGS_STORAGE_KEY || !event.newValue) return

      try {
        const next = normalizeLanguageSettings(
          JSON.parse(event.newValue) as SystemLanguageSettings
        )
        setLanguageSettingsState(next)
      } catch {
        // Ignore malformed storage payloads.
      }
    }

    window.addEventListener("storage", onStorage)

    let unlisten: (() => void) | null = null
    let cancelled = false

    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<SystemLanguageSettings>(
          LANGUAGE_SETTINGS_UPDATED_EVENT,
          (event) => {
            if (cancelled) return
            setLanguageSettings(event.payload)
          }
        )
      )
      .then((dispose) => {
        if (cancelled) {
          disposeTauriListener(dispose, "I18nProvider.languageSettings")
          return
        }
        unlisten = dispose
      })
      .catch(() => {
        // Ignore when running in non-tauri environment.
      })

    return () => {
      cancelled = true
      window.removeEventListener("storage", onStorage)
      disposeTauriListener(unlisten, "I18nProvider.languageSettings")
    }
  }, [setLanguageSettings])

  useEffect(() => {
    let cancelled = false
    // 后端设置取到过一次就不再取；取的时候又连上了，结束后没取到就再取一次
    let fetched = false
    let inFlight = false
    let retryPending = false

    // 没网时打开或刷新页面（#2161）：先用本机存的副本，后端返回后再以它为准。
    // 放在 effect 里而不是 useState 的初始值里，免得和静态导出的首屏对不上。
    const stored = readStoredLanguageSettings()
    if (stored) {
      setLanguageSettingsState(stored)
      // 存过就不等后端（#2235）；后端返回后照旧以它为准
      setSettingsBootReady(true)
    }

    // 没存过、后端也没给出设置：按系统语言进界面，不写进本机副本
    let bootSettled = Boolean(stored)
    const settleBoot = () => {
      if (cancelled || bootSettled) return
      bootSettled = true
      if (!fetched) setLanguageSettingsState(DEFAULT_LANGUAGE_SETTINGS)
      setSettingsBootReady(true)
    }
    const bootTimer = bootSettled ? null : setTimeout(settleBoot, BOOT_WAIT_MS)

    // 界面语言是这台电脑上 app 的设置，以本机库里存的为准：这里开机取的时候
    // 远端窗口的 transport 还没配好，取的就是本机那份。远端窗口里改语言时
    // 本机和远端服务器各存一份（`updateSystemLanguageSettings`），重启后不会
    // 变回去。
    const load = () => {
      if (cancelled || fetched) return
      if (inFlight) {
        retryPending = true
        return
      }
      inFlight = true
      retryPending = false
      getSystemLanguageSettings()
        .then((settings) => {
          if (cancelled) return
          fetched = true
          if (bootTimer) clearTimeout(bootTimer)
          bootSettled = true
          setLanguageSettings(settings)
          setSettingsBootReady(true)
        })
        .catch((err) => {
          console.error("[i18n] load language settings failed:", err)
        })
        .finally(() => {
          inFlight = false
          if (cancelled) return
          setLanguageSettingsLoaded(true)
          if (bootTimer) clearTimeout(bootTimer)
          settleBoot()
          if (!fetched && retryPending) load()
        })
    }

    load()
    // 第一次没取到（没网）时，网页连接就绪后再取一次；包括没网时打开页面、
    // 之后第一次连上的情况。桌面端没有这个回调，返回 null。
    const unsubscribeReady = onTransportReady(load)

    return () => {
      cancelled = true
      if (bootTimer) clearTimeout(bootTimer)
      unsubscribeReady?.()
    }
  }, [setLanguageSettings])

  const appLocale = useMemo(
    () => resolveAppLocale(languageSettings, systemLocaleCandidates),
    [languageSettings, systemLocaleCandidates]
  )

  useEffect(() => {
    if (!languageSettingsLoaded) return
    persistLanguageCookies(languageSettings, appLocale)
  }, [appLocale, languageSettings, languageSettingsLoaded])

  // Push the resolved locale to the system tray menu (Tauri only). The
  // tray was built once at app startup with whatever was persisted then,
  // so without this it would stay stale after a language change.
  // iOS 壳里有 Tauri 的注入对象，但按网页版运行，不调桌面命令（#1342）。
  useEffect(() => {
    if (!isDesktop()) return
    void import("@/lib/tauri")
      .then((t) => t.setTrayLocale(appLocale))
      .catch(() => {
        // Tray refresh is best-effort: the tray may not be installed
        // (Linux without a status-bar host), and a stale label is a
        // smaller problem than crashing the i18n provider.
      })
  }, [appLocale])

  // 语言包失败或超时时，加载画面不再等这种语言（先用手上的英文文案进界面）
  const [messagesGaveUpLocale, setMessagesGaveUpLocale] =
    useState<AppLocale | null>(null)
  // 语言包加载失败过：网页连接就绪时再加载一次（#2235）
  const messagesFailedRef = useRef(false)
  const [messagesRetry, setMessagesRetry] = useState(0)

  useEffect(() => {
    const unsubscribe = onTransportReady(() => {
      if (!messagesFailedRef.current) return
      messagesFailedRef.current = false
      setMessagesRetry((n) => n + 1)
    })
    return () => {
      unsubscribe?.()
    }
  }, [])

  useEffect(() => {
    if (appLocale === messagesLocale) {
      return
    }
    let cancelled = false
    const giveUpTimer = setTimeout(() => {
      if (!cancelled) setMessagesGaveUpLocale(appLocale)
    }, BOOT_WAIT_MS)

    getMessagesForLocale(appLocale)
      .then((nextMessages) => {
        if (!cancelled) {
          setMessages(nextMessages)
          setMessagesLocale(appLocale)
        }
      })
      .catch((err) => {
        console.error("[i18n] load locale messages failed:", err)
        if (cancelled) return
        messagesFailedRef.current = true
        setMessagesGaveUpLocale(appLocale)
      })
      .finally(() => {
        clearTimeout(giveUpTimer)
      })

    return () => {
      cancelled = true
      clearTimeout(giveUpTimer)
    }
  }, [appLocale, messagesLocale, messagesRetry])

  const localeReady =
    appLocale === messagesLocale || messagesGaveUpLocale === appLocale
  const appReady = settingsBootReady && localeReady
  // 进过一次界面就不再退回加载画面：之后语言切换只换文案，不卸掉整个界面
  // （否则本机副本先进界面、后端设置再切语言时，会把用户正在打的字一起卸掉）
  const [booted, setBooted] = useState(false)
  if (appReady && !booted) setBooted(true)
  const activeIntlLocale = toIntlLocale(messagesLocale)
  const dir = activeIntlLocale === "ar" ? "rtl" : "ltr"

  useEffect(() => {
    document.documentElement.lang = activeIntlLocale
    document.documentElement.dir = dir
  }, [activeIntlLocale, dir])

  const contextValue = useMemo<AppI18nContextValue>(
    () => ({
      appLocale,
      languageSettings,
      languageSettingsLoaded,
      setLanguageSettings,
    }),
    [appLocale, languageSettings, languageSettingsLoaded, setLanguageSettings]
  )

  return (
    <AppI18nContext.Provider value={contextValue}>
      <NextIntlClientProvider locale={activeIntlLocale} messages={messages}>
        {/* Radix components take their direction from context, not from the
            page: without this, every Tabs root stamps `dir="ltr"` on itself,
            so in Arabic whatever sits inside a tab (switches, rows, menus)
            stays left-to-right while the page around it is right-to-left. */}
        <Direction.DirectionProvider dir={dir}>
          {appReady || booted ? children : <AppBootLoading />}
        </Direction.DirectionProvider>
      </NextIntlClientProvider>
    </AppI18nContext.Provider>
  )
}
