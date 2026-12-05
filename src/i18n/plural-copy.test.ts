import { createTranslator } from "next-intl"
import { describe, expect, it } from "vitest"

import de from "./messages/de.json"
import en from "./messages/en.json"
import es from "./messages/es.json"
import fr from "./messages/fr.json"
import pt from "./messages/pt.json"

// ACanvasHERE/dodoer#1919：这些数量文案改成 ICU plural，数量为 1 时显示单数，
// 不再出现「1 conversations」「(s)」「(en)」这类写法。
const MESSAGES = { en, de, es, fr, pt } as const

// [key, 数量为 1 时, 数量为 3 时]
const CASES: Record<keyof typeof MESSAGES, [string, string, string][]> = {
  en: [
    [
      "Folder.sidebar.manageConversations.confirmDeleteTitle",
      "Delete 1 conversation?",
      "Delete 3 conversations?",
    ],
    [
      "Folder.sidebar.manageConversations.toastDeleted",
      "Deleted 1 conversation",
      "Deleted 3 conversations",
    ],
    [
      "Folder.sidebar.manageConversations.toastStatusUpdated",
      "Updated status for 1 conversation",
      "Updated status for 3 conversations",
    ],
    [
      "Folder.statusBar.stats.conversations",
      "1 conversation",
      "3 conversations",
    ],
    [
      "BackupSettings.history.exportSuccess",
      "Exported 1 conversation",
      "Exported 3 conversations",
    ],
    [
      "BackupSettings.history.importInvalid",
      "1 conversation could not be read and was skipped",
      "3 conversations could not be read and were skipped",
    ],
    ["TokenUsage.daysValue", "1 day", "3 days"],
    ["TokenUsage.sessionsCount", "1 session", "3 sessions"],
    [
      "TokenUsage.streakLongestDays",
      "Longest streak 1 day",
      "Longest streak 3 days",
    ],
    [
      "TokenUsage.archetypeSteadyDesc",
      "1 day of shipping.",
      "3 days of shipping.",
    ],
  ],
  de: [
    [
      "Folder.sidebar.manageConversations.confirmDeleteTitle",
      "1 Konversation löschen?",
      "3 Konversationen löschen?",
    ],
    [
      "Folder.sidebar.manageConversations.toastDeleted",
      "1 Konversation gelöscht",
      "3 Konversationen gelöscht",
    ],
    [
      "Folder.sidebar.manageConversations.toastStatusUpdated",
      "Status von 1 Konversation aktualisiert",
      "Status von 3 Konversationen aktualisiert",
    ],
    [
      "Folder.statusBar.stats.conversations",
      "1 Konversation",
      "3 Konversationen",
    ],
    [
      "BackupSettings.history.exportSuccess",
      "1 Gespräch exportiert",
      "3 Gespräche exportiert",
    ],
    [
      "BackupSettings.history.importInvalid",
      "1 Gespräch konnte nicht gelesen werden und wurde übersprungen",
      "3 Gespräche konnten nicht gelesen werden und wurden übersprungen",
    ],
    ["TokenUsage.daysValue", "1 Tag", "3 Tage"],
    ["TokenUsage.sessionsCount", "1 Sitzung", "3 Sitzungen"],
    [
      "TokenUsage.streakLongestDays",
      "Längste Serie: 1 Tag",
      "Längste Serie: 3 Tage",
    ],
    ["TokenUsage.archetypeSteadyDesc", "1 Tag geliefert.", "3 Tage geliefert."],
  ],
  es: [
    [
      "Folder.sidebar.manageConversations.confirmDeleteTitle",
      "¿Eliminar 1 conversación?",
      "¿Eliminar 3 conversaciones?",
    ],
    [
      "Folder.sidebar.manageConversations.toastDeleted",
      "Se eliminó 1 conversación",
      "Se eliminaron 3 conversaciones",
    ],
    [
      "Folder.sidebar.manageConversations.toastStatusUpdated",
      "Estado actualizado para 1 conversación",
      "Estado actualizado para 3 conversaciones",
    ],
    [
      "Folder.statusBar.stats.conversations",
      "1 conversación",
      "3 conversaciones",
    ],
    [
      "BackupSettings.history.exportSuccess",
      "1 conversación exportada",
      "3 conversaciones exportadas",
    ],
    [
      "BackupSettings.history.importInvalid",
      "1 conversación no se pudo leer y se omitió",
      "3 conversaciones no se pudieron leer y se omitieron",
    ],
    ["TokenUsage.daysValue", "1 día", "3 días"],
    ["TokenUsage.sessionsCount", "1 sesión", "3 sesiones"],
    [
      "TokenUsage.streakLongestDays",
      "Racha más larga: 1 día",
      "Racha más larga: 3 días",
    ],
    [
      "TokenUsage.archetypeSteadyDesc",
      "1 día entregando.",
      "3 días entregando.",
    ],
  ],
  fr: [
    [
      "Folder.sidebar.manageConversations.confirmDeleteTitle",
      "Supprimer 1 conversation ?",
      "Supprimer 3 conversations ?",
    ],
    [
      "Folder.sidebar.manageConversations.toastDeleted",
      "1 conversation supprimée",
      "3 conversations supprimées",
    ],
    [
      "Folder.sidebar.manageConversations.toastStatusUpdated",
      "Statut mis à jour pour 1 conversation",
      "Statut mis à jour pour 3 conversations",
    ],
    ["Folder.statusBar.stats.conversations", "1 discussion", "3 discussions"],
    [
      "BackupSettings.history.exportSuccess",
      "1 conversation exportée",
      "3 conversations exportées",
    ],
    [
      "BackupSettings.history.importInvalid",
      "1 conversation illisible a été ignorée",
      "3 conversations illisibles ont été ignorées",
    ],
    ["TokenUsage.daysValue", "1 jour", "3 jours"],
    ["TokenUsage.sessionsCount", "1 session", "3 sessions"],
    [
      "TokenUsage.streakLongestDays",
      "Plus longue série : 1 jour",
      "Plus longue série : 3 jours",
    ],
    [
      "TokenUsage.archetypeSteadyDesc",
      "1 jour de livraison.",
      "3 jours de livraison.",
    ],
  ],
  pt: [
    [
      "Folder.sidebar.manageConversations.confirmDeleteTitle",
      "Excluir 1 conversa?",
      "Excluir 3 conversas?",
    ],
    [
      "Folder.sidebar.manageConversations.toastDeleted",
      "1 conversa excluída",
      "3 conversas excluídas",
    ],
    [
      "Folder.sidebar.manageConversations.toastStatusUpdated",
      "Status atualizado para 1 conversa",
      "Status atualizado para 3 conversas",
    ],
    ["Folder.statusBar.stats.conversations", "1 conversa", "3 conversas"],
    [
      "BackupSettings.history.exportSuccess",
      "1 conversa exportada",
      "3 conversas exportadas",
    ],
    [
      "BackupSettings.history.importInvalid",
      "1 conversa não pôde ser lida e foi ignorada",
      "3 conversas não puderam ser lidas e foram ignoradas",
    ],
    ["TokenUsage.daysValue", "1 dia", "3 dias"],
    ["TokenUsage.sessionsCount", "1 sessão", "3 sessões"],
    [
      "TokenUsage.streakLongestDays",
      "Maior sequência: 1 dia",
      "Maior sequência: 3 dias",
    ],
    [
      "TokenUsage.archetypeSteadyDesc",
      "1 dia entregando.",
      "3 dias entregando.",
    ],
  ],
}

describe("count copy uses the singular for one", () => {
  for (const [name, cases] of Object.entries(CASES)) {
    const locale = name as keyof typeof MESSAGES
    const t = createTranslator({
      locale,
      messages: MESSAGES[locale] as never,
    })
    it.each(cases)(`${locale} %s`, (key, one, three) => {
      // archetypeSteadyDesc 的参数叫 days，其余都叫 count
      const arg = key.endsWith("archetypeSteadyDesc") ? "days" : "count"
      expect(t(key as never, { [arg]: 1 } as never)).toBe(one)
      expect(t(key as never, { [arg]: 3 } as never)).toBe(three)
    })
  }
})
