"use client"

// 「设置 → 账户」的「项目」一组：等我接受的项目邀请、交给我的项目。和收件箱是同一
// 份数据、同一套动作（`project-inbox.ts`）。没有邀请也没有交接时整组不画。

import { useId } from "react"
import { Loader2 } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import {
  AccountPortalButton,
  AccountRow,
  AccountRowButton,
  AccountRowName,
  AccountRowNote,
  AccountSection,
} from "@/components/cowork/account-rows"
import {
  handoffLine,
  teamTimeText,
  useHandoffsSeen,
  useProjectInviteAnswers,
  useProjectInvitesSupported,
  useTeamHandoffs,
} from "@/components/cowork/project-inbox"
import { Button } from "@/components/ui/button"
import { useCoworkText } from "@/lib/cowork/i18n"
import {
  useCoworkTeamPolling,
  type TeamHandoffItem,
  type TeamProjectInvite,
} from "@/lib/cowork/team"
import {
  useCoworkTeamInboxMode,
  useCoworkTeamStore,
} from "@/stores/cowork-team-store"

export function AccountProjects({
  onOpenPortal,
}: {
  onOpenPortal: (path: string) => void
}) {
  const supported = useProjectInvitesSupported()
  const active = useCoworkTeamInboxMode() !== null && supported
  // 设置页单独打开时没有别人在拉 `summary`
  useCoworkTeamPolling(active)
  const invites = useCoworkTeamStore((s) => s.summary?.projectInvites)
  const answers = useProjectInviteAnswers()
  const handoffs = useTeamHandoffs(active)
  useHandoffsSeen(handoffs.list, active)
  const ct = useCoworkText()

  if (!active) return null
  // 只是被拉进项目、没有人交接的不算（收件箱的「交给我的」里有）
  const handed = (handoffs.list ?? []).filter((x) => x.handoffs.length > 0)
  const invited = invites ?? []
  if (invited.length === 0 && handed.length === 0 && handoffs.error === null)
    return null
  return (
    <AccountSection title={ct("inboxFilterProjects")}>
      {handoffs.error !== null && (
        <HandoffsError message={handoffs.error} onRetry={handoffs.load} />
      )}
      {(invited.length > 0 || handed.length > 0) && (
        <ul className="divide-y divide-border/60">
          {invited.map((invite) => (
            <InviteRow
              key={`invite:${invite.project}`}
              invite={invite}
              busy={answers.busy[invite.project]}
              error={answers.errors[invite.project]}
              onAnswer={(accept) => answers.answer(invite, accept)}
            />
          ))}
          {handed.map((item) => (
            <HandoffRow
              key={`handoff:${item.project}`}
              item={item}
              onOpenDoc={() => onOpenPortal("/me")}
            />
          ))}
        </ul>
      )}
    </AccountSection>
  )
}

function InviteRow({
  invite,
  busy,
  error,
  onAnswer,
}: {
  invite: TeamProjectInvite
  busy: "accept" | "decline" | undefined
  error: string | undefined
  onAnswer: (accept: boolean) => void
}) {
  const t = useTranslations("CoworkTeam")
  const ct = useCoworkText()
  const locale = useLocale()
  const nameId = useId()
  return (
    <li>
      <AccountRow
        stack
        actions={
          <>
            <AccountRowButton
              nameId={nameId}
              variant="default"
              className="min-w-17"
              disabled={busy !== undefined}
              onClick={() => onAnswer(true)}
            >
              {busy === "accept" && (
                <Loader2 aria-hidden="true" className="size-3 animate-spin" />
              )}
              {busy === "accept"
                ? ct("inboxProjectJoining")
                : t("inboxGroupInviteAccept")}
            </AccountRowButton>
            <AccountRowButton
              nameId={nameId}
              className="min-w-17"
              disabled={busy !== undefined}
              onClick={() => onAnswer(false)}
            >
              {t("inboxGroupInviteDecline")}
            </AccountRowButton>
          </>
        }
      >
        <AccountRowName
          id={nameId}
          name={invite.project}
          badge={ct("accountInvite")}
          tone="attention"
        />
        <AccountRowNote>
          {ct("accountInviteLine", {
            name: invite.byLabel,
            time: teamTimeText(invite.at, locale),
          })}
        </AccountRowNote>
        <AccountRowNote wrap>{ct("projectInviteMeaning")}</AccountRowNote>
        {error !== undefined && (
          <p role="alert" className="text-xs break-words text-destructive">
            {t("inboxGroupInviteFailed", { message: error })}
          </p>
        )}
      </AccountRow>
    </li>
  )
}

function HandoffRow({
  item,
  onOpenDoc,
}: {
  item: TeamHandoffItem
  onOpenDoc: () => void
}) {
  const ct = useCoworkText()
  const locale = useLocale()
  const nameId = useId()
  return (
    <li>
      <AccountRow
        actions={
          item.handoffs[0]?.doc && (
            <AccountPortalButton
              nameId={nameId}
              label={ct("accountHandoffDoc")}
              shortLabel={ct("accountHandoffDocShort")}
              onClick={onOpenDoc}
            />
          )
        }
      >
        <AccountRowName
          id={nameId}
          name={item.project}
          badge={ct("accountHandoff")}
        />
        <AccountRowNote>{handoffLine(item, locale, ct)}</AccountRowNote>
      </AccountRow>
    </li>
  )
}

function HandoffsError({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}) {
  const t = useTranslations("CoworkTeam")
  const ct = useCoworkText()
  return (
    <AccountRow
      actions={
        <Button variant="outline" size="sm" onClick={onRetry}>
          {t("retry")}
        </Button>
      }
    >
      <p role="alert" className="text-xs break-words text-destructive">
        {ct("inboxHandoffsFailed", { message })}
      </p>
    </AccountRow>
  )
}
