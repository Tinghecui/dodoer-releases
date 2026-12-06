import { createTranslator } from "next-intl"
import { describe, expect, it } from "vitest"

import ar from "./messages/ar.json"
import de from "./messages/de.json"
import en from "./messages/en.json"
import es from "./messages/es.json"
import fr from "./messages/fr.json"
import ja from "./messages/ja.json"
import ko from "./messages/ko.json"
import pt from "./messages/pt.json"
import zhCN from "./messages/zh-CN.json"
import zhTW from "./messages/zh-TW.json"

type MessageNode = string | { [key: string]: MessageNode }

function collectKeys(node: MessageNode, prefix = ""): string[] {
  if (typeof node === "string") {
    return [prefix]
  }
  const out: string[] = []
  for (const [key, value] of Object.entries(node)) {
    const next = prefix ? `${prefix}.${key}` : key
    out.push(...collectKeys(value, next))
  }
  return out
}

const reference = new Set(collectKeys(en as MessageNode))

// `en.json` is the source of truth. Any missing key in another locale fails
// the test with the exact dotted path, making translation gaps grep-able.
describe("i18n locale key parity vs en.json", () => {
  it.each([
    ["ar", ar],
    ["de", de],
    ["es", es],
    ["fr", fr],
    ["ja", ja],
    ["ko", ko],
    ["pt", pt],
    ["zh-CN", zhCN],
    ["zh-TW", zhTW],
  ] as const)("%s has the same key set as en", (_locale, messages) => {
    const localeKeys = new Set(collectKeys(messages as MessageNode))
    const missing = [...reference].filter((k) => !localeKeys.has(k))
    const extra = [...localeKeys].filter((k) => !reference.has(k))
    expect({ missing, extra }).toEqual({ missing: [], extra: [] })
  })
})

const ALL_LOCALES = [
  ["en", en],
  ["ar", ar],
  ["de", de],
  ["es", es],
  ["fr", fr],
  ["ja", ja],
  ["ko", ko],
  ["pt", pt],
  ["zh-CN", zhCN],
  ["zh-TW", zhTW],
] as const

// Every message goes through ICU MessageFormat, which reserves `<tag>`, `{`,
// `}` and `#`. A string like `<QODER_CONFIG_DIR>/settings.json` parses as an
// unclosed tag and falls back to rendering the KEY — visible in the UI as
// `qoder.configDescription`, and only in the one locale that has it.
//
// The check runs the real production path (`createTranslator`) rather than a
// regex, so it fails on exactly what users would see fail, and it fails with
// the dotted path so the offending string is grep-able.
describe("i18n messages are valid ICU", () => {
  it.each(ALL_LOCALES)("%s renders every message", (locale, messages) => {
    const broken: string[] = []
    const t = createTranslator({
      locale,
      messages: messages as Record<string, MessageNode>,
      onError: () => {},
      // A message that fails to parse reaches here with its own key; anything
      // that needs real ICU arguments renders as its key too, which is fine —
      // we only care that the parse itself succeeded.
      getMessageFallback: ({ key, error }) => {
        if (error?.code === "INVALID_MESSAGE") broken.push(key)
        return key
      },
    })
    for (const key of collectKeys(messages as MessageNode)) {
      // Placeholders are supplied loosely: an unknown-argument error is not an
      // ICU syntax problem, and `getMessageFallback` only records the syntax one.
      t(key as never, { count: 1, name: "x", value: "x" } as never)
    }
    expect(broken).toEqual([])
  })
})

// A task id inside an Arabic sentence: the `#` is a neutral character, so in
// a right-to-left line it attaches to the Arabic around it and is drawn after
// the id (`beecec7d#`). Isolated, the id reads as the one token it is.
describe("Arabic keeps a task id one left-to-right token", () => {
  const t = createTranslator({
    locale: "ar",
    messages: ar as Record<string, MessageNode>,
  })
  it.each([
    ["Folder.chat.activity.row.background", { id: "beecec7d" }, "#beecec7d"],
    [
      "Folder.chat.delegation.waitForResult",
      { task: "#14be49e7" },
      "#14be49e7",
    ],
    ["Folder.chat.delegation.cancelTask", { task: "#14be49e7" }, "#14be49e7"],
  ] as const)("%s", (key, values, id) => {
    expect(t(key as never, values as never)).toContain(`\u2066${id}\u2069`)
  })
})

// #178: the board's Done column also holds the canceled tasks, so it is named
// for "ended", not "finished" — in every locale, never the word the finished
// status itself uses. The unread mark of a canceled task's session says
// "cancelled".
describe("the Done column reads as ended, not finished (#178)", () => {
  it("names it 已结束 in Simplified Chinese", () => {
    expect(zhCN.Tasks.colDone).toBe("已结束")
    expect(zhCN.Tasks.emptyColDone).toBe("还没有已结束的任务")
    expect(zhCN.Folder.sidebar.statusUnreadCancelledBadge).toBe(
      "已取消，尚未查看"
    )
  })

  it.each([
    ["ar", ar],
    ["de", de],
    ["en", en],
    ["es", es],
    ["fr", fr],
    ["ja", ja],
    ["ko", ko],
    ["pt", pt],
    ["zh-CN", zhCN],
    ["zh-TW", zhTW],
  ] as const)("%s keeps it apart from the finished status", (_, messages) => {
    expect(messages.Tasks.colDone).not.toBe(messages.Tasks.statusDone)
    expect(messages.Folder.sidebar.statusUnreadCancelledBadge).not.toBe(
      messages.Folder.sidebar.statusUnreadBadge
    )
  })
})

// #412：静默升级每次都会上报一条升级记录，「发送诊断数据」的「会发什么」
// 先写上它（每个语言都要有），「不会发什么」不变。
describe("the diagnostics note lists the software update records (#412)", () => {
  it.each([
    [
      "en",
      en,
      "the outcome of each software update (from which version to which, whether it succeeded, how long each step took, automatic or manual)",
    ],
    [
      "zh-CN",
      zhCN,
      "每次软件更新的结果（从哪个版本到哪个版本、成功还是失败、各步花了多久、是自动还是手动）",
    ],
    [
      "zh-TW",
      zhTW,
      "每次軟體更新的結果（從哪個版本到哪個版本、成功還是失敗、各步驟花了多久、是自動還是手動）",
    ],
    ["ja", ja, "ソフトウェア更新ごとの結果"],
    ["ko", ko, "각 소프트웨어 업데이트의 결과"],
    ["es", es, "el resultado de cada actualización de software"],
    ["de", de, "das Ergebnis jedes Software-Updates"],
    ["fr", fr, "le résultat de chaque mise à jour du logiciel"],
    ["pt", pt, "o resultado de cada atualização do software"],
    ["ar", ar, "نتيجة كل تحديث للبرنامج"],
  ] as const)("%s", (_, messages, phrase) => {
    expect(messages.CrashReportSettings.whatIsSent).toContain(phrase)
  })

  it("leaves what is not sent unchanged", () => {
    expect(zhCN.CrashReportSettings.whatIsNotSent).toBe(
      "不会发送：对话内容、代码和文件内容、文件路径、网址、终端输出、你的用户名。"
    )
    expect(en.CrashReportSettings.whatIsNotSent).toBe(
      "Not sent: conversation content, code and file contents, file paths, web addresses, terminal output, your user name."
    )
  })
})

// 繁中界面侧栏的未读状态和拖动把手要用台湾用语，不能照抄简体的「查看」「拖拽」。
describe("zh-TW sidebar status uses Traditional wording", () => {
  it.each([
    ["statusUnreadBadge", "已完成，尚未檢視"],
    ["statusUnreadCancelledBadge", "已取消，尚未檢視"],
    ["statusCancelledUnreadBadge", "本輪未完成，尚未檢視"],
    ["reorderHandle", "拖曳排序"],
  ] as const)("%s", (key, expected) => {
    expect(zhTW.Folder.sidebar[key]).toBe(expected)
  })
})

describe("中文界面里我们自己的文字不留英文（#2456）", () => {
  it.each([
    ["zh-CN", zhCN],
    ["zh-TW", zhTW],
  ] as const)(
    "%s 的主题颜色、技能、智能体页标题已翻译",
    (_locale, messages) => {
      for (const [key, value] of Object.entries(
        messages.AppearanceSettings.themeColor.options
      )) {
        expect(value).not.toBe(
          en.AppearanceSettings.themeColor.options[
            key as keyof typeof en.AppearanceSettings.themeColor.options
          ]
        )
      }
      expect(messages.SettingsShell.nav.skills).not.toBe(
        en.SettingsShell.nav.skills
      )
      expect(messages.SkillsSettings.title).not.toBe(en.SkillsSettings.title)
      expect(messages.AcpAgentSettings.title).not.toMatch(/Agent SDK管理/)
    }
  )
})
