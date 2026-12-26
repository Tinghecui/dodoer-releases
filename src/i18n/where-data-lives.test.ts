// 设置里说「东西在哪台机器上」的话。网页版打开设置时，数据、令牌、装好的命令行
// 都在服务器上，写「这台设备」会让人找错地方；恢复备份时还会丢数据。
// - 分两句的：`xxx` 给只用本机的桌面，`xxxOnServer` 给网页版和连着服务器的窗口；
// - 只有一句的：两边都说得对，不提「这台设备」「本地」。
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

const ALL = { ar, de, en, es, fr, ja, ko, pt, "zh-CN": zhCN, "zh-TW": zhTW }
type Locale = keyof typeof ALL

const HERE: Record<Locale, RegExp> = {
  ar: /هذا الجهاز|هذا الكمبيوتر|محلي/,
  de: /diese[mnrs]? (Gerät|Rechner|Computer|Maschine)|lokal/i,
  en: /this (machine|device|computer)|\blocal/i,
  es: /est[ea] (equipo|dispositivo|máquina|ordenador)|\blocal/i,
  fr: /cet(te)? (machine|appareil|ordinateur)|\blocal|\blocaux/i,
  ja: /この(マシン|デバイス|端末|コンピューター)|ローカル/,
  ko: /이 (기기|컴퓨터)|로컬/,
  pt: /(d|n)?est[ea] (máquina|dispositivo|computador)|\bloca[li]/i,
  "zh-CN": /这台|本机|本地/,
  "zh-TW": /這台|本機|本地/,
}
const SERVER: Record<Locale, RegExp> = {
  ar: /خادم/,
  de: /Server/,
  en: /server/,
  es: /servidor/,
  fr: /serveur/,
  ja: /サーバー/,
  ko: /서버/,
  pt: /servidor/,
  "zh-CN": /服务器/,
  "zh-TW": /伺服器/,
}

const TWO_VERSIONS = [
  "SystemSettings.dataDescription",
  "BackupSettings.export.description",
  "BackupSettings.restore.description",
  "BackupSettings.restore.replaceWarning",
  "BackupSettings.restore.confirmTitle",
  "BackupSettings.restore.confirmBody",
  "BackupSettings.restore.result.needsRestart",
  "BackupSettings.snapshots.rollbackConfirmBody",
  "ConfigSyncSettings.importConfirmBody",
  "ConfigSyncSettings.restoreConfirmBody",
  "ConfigSyncSettings.rollbackHint",
  "ConfigSyncSettings.passphraseHint",
  "configSync.error.credentialsUnreadable",
]
const TRUE_IN_BOTH = [
  "BackupSettings.history.importSuccess",
  "ConfigSyncSettings.assistantsRenamed",
  "configSync.error.noRollback",
  "configSync.error.notEncrypted",
  "VersionControlSettings.githubDescription",
  "VersionControlSettings.gitlabDescription",
  "VersionControlSettings.giteaDescription",
  "VersionControlSettings.cnbDescription",
  "LogsSettings.sectionDescription",
  "SystemSettings.cliAccessDescription",
  "SystemSettings.cliAccessOff",
  "CodexModelEditor.catalogSource.pendingLocalChanges",
  "AcpAgentSettings.version.systemMissing",
  "AcpAgentSettings.antigravity.methodHints.oauth-personal",
  "AcpAgentSettings.antigravity.methodHints.oauth-business",
  "AcpAgentSettings.customAgentSpecHint",
]

// 恢复时技能也会整个换掉，哪一句列了换掉的东西，哪一句就要有技能
const LISTS_WHAT = [
  "BackupSettings.export.description",
  "BackupSettings.restore.replaceWarning",
  "BackupSettings.restore.confirmBody",
].flatMap((path) => [path, `${path}OnServer`])
const SKILLS = (locale: Locale) =>
  locale.startsWith("zh") ? /技能/ : /skills/i

// 说法和实际对齐
const KEYCHAIN: Record<Locale, RegExp> = {
  ar: /سلسلة/,
  de: /Schlüsselbund/i,
  en: /key(chain|ring)/i,
  es: /llavero/i,
  fr: /trousseau/i,
  ja: /キー(チェーン|リング)/,
  ko: /키(체인|링)/,
  pt: /porta-chaves|chaveiro/i,
  "zh-CN": /钥匙/,
  "zh-TW": /鑰匙/,
}
const IF: Record<Locale, RegExp> = {
  ar: /إذا/,
  de: /\bfalls\b/i,
  en: /\bif\b/i,
  es: /\bsi\b/i,
  fr: /\bsi\b/i,
  ja: /場合/,
  ko: /경우/,
  pt: /\bse\b/i,
  "zh-CN": /如果/,
  "zh-TW": /如果/,
}
const PORTAL: Record<Locale, RegExp> = {
  ar: /البوابة/,
  de: /Portal/,
  en: /portal/i,
  es: /portal/i,
  fr: /portail/i,
  ja: /ポータル/,
  ko: /포털/,
  pt: /portal/i,
  "zh-CN": /门户/,
  "zh-TW": /入口網站/,
}
const TOKENS: Record<Locale, RegExp> = {
  ar: /رموز تسجيل الدخول/,
  de: /Anmelde-Tokens/,
  en: /sign-in tokens/,
  es: /tokens de inicio de sesión/,
  fr: /jetons de connexion/,
  ja: /ログイントークン/,
  ko: /로그인 토큰/,
  pt: /tokens de login/,
  "zh-CN": /登录令牌/,
  "zh-TW": /登入權杖/,
}
const DO_NOT_SHARE: Record<Locale, RegExp> = {
  ar: /لا تشارك/,
  de: /Gib .*weiter/,
  en: /don't share/i,
  es: /no (la )?compartas/i,
  fr: /ne (la )?partagez/i,
  ja: /他人に渡さないで/,
  ko: /다른 사람에게 보내지 마세요/,
  pt: /não (o )?compartilhe/i,
  "zh-CN": /别.*发给别人/,
  "zh-TW": /別.*傳給別人/,
}
const WARNS_ABOUT_TOKENS = [
  "BackupSettings.export.noPassphraseWarning",
  "BackupSettings.export.passphraseLossWarning",
  "BackupSettings.restore.tokensNote",
]

function text(locale: Locale, path: string): string {
  let node: unknown = ALL[locale]
  for (const key of path.split("."))
    node = (node as Record<string, unknown> | undefined)?.[key]
  return typeof node === "string" ? node : ""
}
const placeholders = (it: string) => (it.match(/\{\w+/g) ?? []).sort()

describe.each(Object.keys(ALL) as Locale[])("%s", (locale) => {
  it.each(TWO_VERSIONS)("%s：在服务器上时说服务器", (path) => {
    const there = text(locale, `${path}OnServer`)
    expect(there).toMatch(SERVER[locale])
    expect(there).not.toMatch(HERE[locale])
    expect(placeholders(there)).toEqual(placeholders(text(locale, path)))
  })

  it.each(LISTS_WHAT)("%s：写上技能", (path) => {
    expect(text(locale, path)).toMatch(SKILLS(locale))
  })

  it.each(WARNS_ABOUT_TOKENS)("%s：备份里有登录令牌，别发给别人", (path) => {
    expect(text(locale, path)).toMatch(TOKENS[locale])
    expect(text(locale, path)).toMatch(DO_NOT_SHARE[locale])
    expect(text(locale, path)).not.toMatch(KEYCHAIN[locale])
  })

  it("口令不说存在钥匙串，只说在这台设备上", () => {
    const hint = text(locale, "ConfigSyncSettings.passphraseHint")
    expect(hint).toMatch(HERE[locale])
    expect(hint).not.toMatch(KEYCHAIN[locale])
  })

  // 服务器版和默认的桌面版都存在一个文件里，只有一部分桌面版用钥匙串
  it("读不出保存的口令：服务器上的不提钥匙串，本机的只说「锁着就解锁」", () => {
    const path = "configSync.error.credentialsUnreadable"
    expect(text(locale, `${path}OnServer`)).not.toMatch(KEYCHAIN[locale])
    expect(text(locale, path)).toMatch(KEYCHAIN[locale])
    expect(text(locale, path)).toMatch(IF[locale])
  })

  it("没有权限写到那个文件夹：不提门户", () => {
    const said = text(locale, "ConfigSyncSettings.exportNoPermission")
    expect(said).toBeTruthy()
    expect(said).not.toMatch(PORTAL[locale])
    expect(text(locale, "ConfigSyncSettings.portalExportDisabled")).toMatch(
      PORTAL[locale]
    )
  })

  it("公司版不能导出备份：写明因为里面有令牌", () => {
    expect(text(locale, "BackupSettings.export.portalDisabled")).toMatch(
      TOKENS[locale]
    )
  })

  it.each(TRUE_IN_BOTH)("%s：不提这台设备", (path) => {
    expect(text(locale, path)).toBeTruthy()
    expect(text(locale, path)).not.toMatch(HERE[locale])
  })
})
