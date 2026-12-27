"use client"

import { useState } from "react"
import { CloudUpload, Download, Upload } from "lucide-react"
import { useTranslations } from "next-intl"

import {
  BackupSettings,
  type DataSyncPane,
} from "@/components/settings/backup-settings"
import { ConfigSyncSettings } from "@/components/settings/config-sync-settings"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ScopeMarkLine } from "@/components/settings/scope-mark"
import { useSettingsTarget } from "@/components/settings/settings-scope"
import { dataIsOnServer } from "@/lib/settings-scope"

/**
 * 「设置 → 数据与同步」（原来是「系统」页最下面的一张卡）。
 *
 * Everything that moves codeg data in or out of this machine, in one card:
 * configuration sync between machines, a whole-machine backup, and restoring
 * from one. They used to be three stacked cards — two of them titled, the third
 * ("pre-restore snapshots") a top-level card for what is really the undo button
 * of the restore flow — which read as three walls rather than one subject.
 *
 * One tab strip, three destinations. The strip lives here rather than inside
 * `BackupSettings` so there is a single level of tabs: `BackupSettings` emits
 * its two `TabsContent` panels straight into this root, and its snapshot list
 * sits at the bottom of the restore panel.
 *
 * Every panel is `forceMount`ed, which keeps the previous behaviour exactly:
 * all three blocks used to be mounted at once, so their loads (snapshot list,
 * sync settings, rollback list) still run when the page opens, and switching
 * tabs never drops an export in flight or an archive already picked.
 *
 * That is why the selected pane is state here rather than Radix's own: a
 * `forceMount`ed panel is hidden by `data-[state=inactive]:hidden`, a
 * stylesheet rule, and under jsdom (no Tailwind) only the `hidden` attribute
 * is honoured — without passing it every assertion in the tests would read
 * straight through whichever tab is not on show, and a tab wired to a panel
 * that does not exist would still look green. Same pairing, and the same
 * reason, as the forge detail sheet's `TabPane`.
 */
export function DataSyncSettings() {
  const t = useTranslations("SystemSettings")
  // The tab labels are the sections' own titles, so the strip stays in sync
  // with what each panel calls itself instead of naming them a second time.
  const tSync = useTranslations("ConfigSyncSettings")
  const tBackup = useTranslations("BackupSettings")
  const [pane, setPane] = useState<DataSyncPane>("sync")
  // 网页版和连着服务器的窗口里，打包的是服务器上的数据，不是手里这台设备的
  const onServer = dataIsOnServer(useSettingsTarget())

  return (
    <ScrollArea className="h-full">
      <div className="w-full space-y-4 p-3 md:p-4">
        <section className="space-y-1">
          <ScopeMarkLine kind="account">
            <h1 className="text-sm font-semibold">{t("dataTitle")}</h1>
          </ScopeMarkLine>
          <p className="text-xs text-muted-foreground">
            {t(onServer ? "dataDescriptionOnServer" : "dataDescription")}
          </p>
        </section>

        <section className="rounded-xl border bg-card p-4">
          <Tabs
            value={pane}
            onValueChange={(next) => setPane(next as DataSyncPane)}
          >
            {/* `min-w-0` + `truncate`: "Konfigurationssynchronisierung" next to two
                more labels overflows a narrow settings pane otherwise. */}
            <TabsList className="w-full">
              <TabsTrigger value="sync" className="min-w-0 flex-1">
                <CloudUpload className="h-3.5 w-3.5" />
                <span className="min-w-0 truncate">{tSync("title")}</span>
              </TabsTrigger>
              <TabsTrigger value="backup" className="min-w-0 flex-1">
                <Download className="h-3.5 w-3.5" />
                <span className="min-w-0 truncate">
                  {tBackup("tabs.backup")}
                </span>
              </TabsTrigger>
              <TabsTrigger value="restore" className="min-w-0 flex-1">
                <Upload className="h-3.5 w-3.5" />
                <span className="min-w-0 truncate">
                  {tBackup("tabs.restore")}
                </span>
              </TabsTrigger>
            </TabsList>

            <TabsContent
              value="sync"
              forceMount
              hidden={pane !== "sync"}
              className="pt-2"
            >
              <ConfigSyncSettings />
            </TabsContent>

            {/* Renders the `backup` and `restore` panels of this same strip. */}
            <BackupSettings pane={pane} />
          </Tabs>
        </section>
      </div>
    </ScrollArea>
  )
}
