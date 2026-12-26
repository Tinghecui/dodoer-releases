"use client"

// 「设置 → 团队管理」的「组」标签（#1882 第 3 行）。两种视角：
// - 兼管理员：看到全部的组；能建组、改名、删组（先确认）、加人（从 `users`
//   里选不在这个组里的人）、移出、设 / 撤组长。
// - 只是组长：服务端只回自己当组长的组；只能加人（输入登录名）和移出普通成员。
// 设 / 撤组长、移出会改别人能看到谁的会话，点了先弹确认说清后果（#1963）。
//
// 谁能做什么全由服务端判断，这里只决定画不画按钮。每次操作后用服务端返回
// 的组刷新那一个组。出错的样子和「成员」标签一样（`TeamAdminErrorNotice`）：
// 登录过期带门户链接，`forbidden`、`not_implemented` 给固定的一句，别的显示
// 服务端给的 message。

import { useCallback, useEffect, useId, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  adminGroupCreate,
  adminGroupDelete,
  adminGroupLeaderSet,
  adminGroupMemberAdd,
  adminGroupMemberRemove,
  adminGroupRename,
  adminGroups,
  adminUsers,
  type AdminGroup,
  type AdminGroupMember,
  type AdminUser,
} from "@/lib/cowork/admin"
import { toCoworkTeamError, type CoworkTeamError } from "@/lib/cowork/team"
import { TeamAdminErrorNotice } from "./team-admin-members"

function useMounted() {
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  return mounted
}

function CreateGroupForm({
  portalUrl,
  onCreated,
}: {
  portalUrl: string | null
  onCreated: (group: AdminGroup) => void
}) {
  const t = useTranslations("CoworkTeam")
  const nameId = useId()
  const [name, setName] = useState("")
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<CoworkTeamError | null>(null)
  const mounted = useMounted()

  const submit = () => {
    const groupName = name.trim()
    if (!groupName || creating) return
    setCreating(true)
    setError(null)
    adminGroupCreate(groupName).then(
      (group) => {
        if (!mounted.current) return
        setCreating(false)
        setName("")
        onCreated(group)
      },
      (err: unknown) => {
        if (!mounted.current) return
        setCreating(false)
        setError(toCoworkTeamError(err))
      }
    )
  }

  return (
    <form
      className="space-y-2 rounded-lg border border-border p-3"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
    >
      <h2 className="text-xs font-semibold">{t("adminGroupCreateTitle")}</h2>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor={nameId} className="text-xs">
            {t("adminGroupCreateName")}
          </Label>
          <Input
            id={nameId}
            autoComplete="off"
            value={name}
            disabled={creating}
            onChange={(event) => setName(event.target.value)}
            className="h-8 w-48"
          />
        </div>
        <Button type="submit" size="sm" disabled={creating || !name.trim()}>
          {creating ? t("adminGroupCreating") : t("adminGroupCreateSubmit")}
        </Button>
      </div>
      {error && <TeamAdminErrorNotice error={error} portalUrl={portalUrl} />}
    </form>
  )
}

function MemberLine({
  member,
  admin,
  busy,
  onRemove,
  onLeader,
}: {
  member: AdminGroupMember
  admin: boolean
  busy: boolean
  onRemove: () => void
  onLeader: (leader: boolean) => void
}) {
  const t = useTranslations("CoworkTeam")
  const leader = member.role === "leader"
  // 组长只能移出普通成员（服务端也这么限）
  const canRemove = admin || !leader
  return (
    <li
      data-admin-group-member={member.name}
      className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1"
    >
      <span className="text-sm">{member.label}</span>
      <span dir="ltr" className="text-xs text-muted-foreground">
        {member.name}
      </span>
      {leader && (
        <span className="rounded bg-muted px-1.5 text-[0.6875rem]">
          {t("adminGroupLeaderBadge")}
        </span>
      )}
      {/* 还没接受邀请：组长看不到他的会话，移出就是撤回邀请 */}
      {member.pending && (
        <span className="rounded border border-border px-1.5 text-[0.6875rem] text-muted-foreground">
          {t("adminGroupPendingBadge")}
        </span>
      )}
      {member.disabled && (
        <span className="text-xs text-destructive">
          {t("adminStatusDisabled")}
        </span>
      )}
      <span className="flex-1" />
      {admin && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => onLeader(!leader)}
        >
          {leader ? t("adminGroupLeaderUnset") : t("adminGroupLeaderSet")}
        </Button>
      )}
      {canRemove && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={onRemove}
        >
          {member.pending
            ? t("adminGroupInviteWithdraw")
            : t("adminGroupMemberRemove")}
        </Button>
      )}
    </li>
  )
}

/** 加人：管理员从 `users` 里选；组长（或 `users` 没读到时）输入登录名。 */
function AddMemberForm({
  candidates,
  busy,
  onAdd,
}: {
  candidates: AdminUser[] | null
  busy: boolean
  onAdd: (name: string) => void
}) {
  const t = useTranslations("CoworkTeam")
  const fieldId = useId()
  const [name, setName] = useState("")
  const picked = name.trim()
  // 选中的人被加进去以后就不在候选里了：清掉
  const value =
    candidates && !candidates.some((user) => user.name === name) ? "" : name

  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        const target = candidates ? value : picked
        if (!target || busy) return
        onAdd(target)
        setName("")
      }}
    >
      <div className="space-y-1">
        {candidates ? (
          <>
            <Label htmlFor={fieldId} className="text-xs">
              {t("adminGroupAddPick")}
            </Label>
            <select
              id={fieldId}
              value={value}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
              className="h-8 min-w-40 rounded-md border border-input bg-background px-2 text-sm"
            >
              <option value="">—</option>
              {candidates.map((user) => (
                <option key={user.name} value={user.name}>
                  {user.label === user.name
                    ? user.name
                    : `${user.label} (${user.name})`}
                </option>
              ))}
            </select>
          </>
        ) : (
          <>
            <Label htmlFor={fieldId} className="text-xs">
              {t("adminGroupAddName")}
            </Label>
            <Input
              id={fieldId}
              dir="ltr"
              autoComplete="off"
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
              className="h-8 w-40"
            />
          </>
        )}
      </div>
      <Button
        type="submit"
        size="sm"
        variant="outline"
        disabled={busy || !(candidates ? value : picked)}
      >
        {t("adminGroupAddSubmit")}
      </Button>
    </form>
  )
}

/** 成员操作确认框的文案：标题带人名和组名，说明写清后果。 */
const CONFIRM_TEXT = {
  leaderSet: {
    title: "adminConfirmGroupLeaderSetTitle",
    body: "adminConfirmGroupLeaderSetBody",
  },
  leaderUnset: {
    title: "adminConfirmGroupLeaderUnsetTitle",
    body: "adminConfirmGroupLeaderUnsetBody",
  },
  remove: {
    title: "adminConfirmGroupMemberRemoveTitle",
    body: "adminConfirmGroupMemberRemoveBody",
  },
  withdraw: {
    title: "adminConfirmGroupInviteWithdrawTitle",
    body: "adminConfirmGroupInviteWithdrawBody",
  },
} as const

function GroupCard({
  group,
  admin,
  users,
  portalUrl,
  deleteError,
  onChanged,
  onAskDelete,
}: {
  group: AdminGroup
  admin: boolean
  /** 管理员读到的全部员工；组长或没读到时是 null，加人改成输入登录名。 */
  users: AdminUser[] | null
  portalUrl: string | null
  /** 删组失败时的错误（删组由外层弹确认、调用）。 */
  deleteError: CoworkTeamError | null
  onChanged: (group: AdminGroup) => void
  onAskDelete: () => void
}) {
  const t = useTranslations("CoworkTeam")
  const renameId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<CoworkTeamError | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  // 等用户确认的成员操作：设组长、撤组长、移出
  const [confirming, setConfirming] = useState<{
    action: "leaderSet" | "leaderUnset" | "remove" | "withdraw"
    member: AdminGroupMember
  } | null>(null)
  const mounted = useMounted()

  const run = (call: () => Promise<AdminGroup>, after?: () => void) => {
    setBusy(true)
    setError(null)
    call().then(
      (next) => {
        if (!mounted.current) return
        setBusy(false)
        // 返回值连组号都没有时，沿用原来的组号
        onChanged(next.id ? next : { ...next, id: group.id })
        after?.()
      },
      (err: unknown) => {
        if (!mounted.current) return
        setBusy(false)
        setError(toCoworkTeamError(err))
      }
    )
  }

  const inGroup = new Set(group.members.map((member) => member.name))
  const candidates = users
    ? users.filter((user) => !inGroup.has(user.name))
    : null

  return (
    <li
      data-admin-group={group.id}
      className="space-y-2 rounded-lg border border-border p-3"
    >
      {renaming !== null ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            const name = renaming.trim()
            if (!name || busy) return
            run(
              () => adminGroupRename(group.id, name),
              () => setRenaming(null)
            )
          }}
        >
          <div className="space-y-1">
            <Label htmlFor={renameId} className="text-xs">
              {t("adminGroupCreateName")}
            </Label>
            <Input
              id={renameId}
              autoComplete="off"
              value={renaming}
              disabled={busy}
              onChange={(event) => setRenaming(event.target.value)}
              className="h-8 w-48"
            />
          </div>
          <Button type="submit" size="sm" disabled={busy || !renaming.trim()}>
            {t("adminGroupRenameSave")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setRenaming(null)}
          >
            {t("adminCancel")}
          </Button>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="flex-1 text-sm font-medium">{group.name}</h2>
          {admin && (
            <>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => setRenaming(group.name)}
              >
                {t("adminGroupRename")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="destructive"
                disabled={busy}
                onClick={onAskDelete}
              >
                {t("adminGroupDelete")}
              </Button>
            </>
          )}
        </div>
      )}
      {group.members.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("adminGroupNoMembers")}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {group.members.map((member) => (
            <MemberLine
              key={member.name}
              member={member}
              admin={admin}
              busy={busy}
              onRemove={() =>
                setConfirming({
                  action: member.pending ? "withdraw" : "remove",
                  member,
                })
              }
              onLeader={(leader) =>
                setConfirming({
                  action: leader ? "leaderSet" : "leaderUnset",
                  member,
                })
              }
            />
          ))}
        </ul>
      )}
      <AddMemberForm
        candidates={candidates}
        busy={busy}
        onAdd={(name) => run(() => adminGroupMemberAdd(group.id, name))}
      />
      {error && <TeamAdminErrorNotice error={error} portalUrl={portalUrl} />}
      {deleteError && (
        <TeamAdminErrorNotice error={deleteError} portalUrl={portalUrl} />
      )}
      <AlertDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirming &&
                t(CONFIRM_TEXT[confirming.action].title, {
                  name: confirming.member.label,
                  group: group.name,
                })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirming &&
                t(CONFIRM_TEXT[confirming.action].body, {
                  name: confirming.member.label,
                })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("adminCancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const pending = confirming
                setConfirming(null)
                if (!pending) return
                const name = pending.member.name
                if (
                  pending.action === "remove" ||
                  pending.action === "withdraw"
                ) {
                  run(() => adminGroupMemberRemove(group.id, name))
                } else {
                  const leader = pending.action === "leaderSet"
                  run(() => adminGroupLeaderSet(group.id, name, leader))
                }
              }}
            >
              {t("adminConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  )
}

export function TeamAdminGroups({
  admin,
  portalUrl,
  onMembers,
}: {
  /** 兼管理员：全部操作；否则是组长视角。 */
  admin: boolean
  portalUrl: string | null
  /** 组长看得到的人（几个组合在一起）读到了、变了。 */
  onMembers?: (members: readonly AdminGroupMember[]) => void
}) {
  const t = useTranslations("CoworkTeam")
  const [groups, setGroups] = useState<AdminGroup[] | null>(null)
  useEffect(() => {
    if (groups) onMembers?.(groups.flatMap((group) => group.members))
  }, [groups, onMembers])
  const [loadError, setLoadError] = useState<CoworkTeamError | null>(null)
  const [users, setUsers] = useState<AdminUser[] | null>(null)
  const [deleting, setDeleting] = useState<AdminGroup | null>(null)
  const [deleteErrors, setDeleteErrors] = useState<
    Readonly<Record<string, CoworkTeamError>>
  >({})
  const mounted = useMounted()

  const load = useCallback(() => {
    adminGroups().then(
      (next) => {
        if (!mounted.current) return
        setGroups(next)
        setLoadError(null)
      },
      (err: unknown) => {
        if (mounted.current) setLoadError(toCoworkTeamError(err))
      }
    )
    // 加人的候选只有管理员要；读不到就退回输入登录名
    if (admin) {
      adminUsers().then(
        (next) => {
          if (mounted.current) setUsers(next)
        },
        () => {}
      )
    }
  }, [admin, mounted])

  useEffect(() => {
    load()
  }, [load])

  const replace = (next: AdminGroup) =>
    setGroups((prev) =>
      prev ? prev.map((group) => (group.id === next.id ? next : group)) : prev
    )

  const remove = (group: AdminGroup) => {
    setDeleteErrors((prev) => {
      const next = { ...prev }
      delete next[group.id]
      return next
    })
    adminGroupDelete(group.id).then(
      () => {
        if (!mounted.current) return
        setGroups((prev) =>
          prev ? prev.filter((item) => item.id !== group.id) : prev
        )
      },
      (err: unknown) => {
        if (!mounted.current) return
        setDeleteErrors((prev) => ({
          ...prev,
          [group.id]: toCoworkTeamError(err),
        }))
      }
    )
  }

  return (
    <div className="space-y-3">
      {loadError ? (
        <TeamAdminErrorNotice error={loadError} portalUrl={portalUrl} />
      ) : groups === null ? (
        <p className="text-xs text-muted-foreground">
          {t("adminGroupsLoading")}
        </p>
      ) : (
        <>
          {admin && (
            <CreateGroupForm
              portalUrl={portalUrl}
              onCreated={(group) =>
                setGroups((prev) => [
                  ...(prev ?? []).filter((item) => item.id !== group.id),
                  group,
                ])
              }
            />
          )}
          {groups.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("adminGroupsEmpty")}
            </p>
          ) : (
            <ul className="space-y-2">
              {groups.map((group) => (
                <GroupCard
                  key={group.id}
                  group={group}
                  admin={admin}
                  users={admin ? users : null}
                  portalUrl={portalUrl}
                  deleteError={deleteErrors[group.id] ?? null}
                  onChanged={replace}
                  onAskDelete={() => setDeleting(group)}
                />
              ))}
            </ul>
          )}
        </>
      )}
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleting &&
                t("adminConfirmGroupDeleteTitle", { group: deleting.name })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("adminConfirmGroupDeleteBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("adminCancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const group = deleting
                setDeleting(null)
                if (group) remove(group)
              }}
            >
              {t("adminConfirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
