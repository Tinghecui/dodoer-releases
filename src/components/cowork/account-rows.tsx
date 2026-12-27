"use client"

// 「设置 → 账户」各组共用的版面：一组一个标题、一张卡片；每行左边是名称（次要的
// 信息在名称下面一行），操作在最右一列。同一组里的按钮一样宽，上下对齐。

import { useId, type ComponentProps, type ReactNode } from "react"
import { ArrowUpRight } from "lucide-react"

import { SettingCard } from "@/components/shared/setting-card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"

export function AccountSection({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  const id = useId()
  return (
    <section className="space-y-2" aria-labelledby={id}>
      <h2 id={id} className="text-sm font-semibold">
        {title}
      </h2>
      <SettingCard>{children}</SettingCard>
    </section>
  )
}

/** `stack`：手机宽度下操作另起一行、平分宽度（一行有两个操作时用）。 */
export function AccountRow({
  children,
  actions,
  stack = false,
  className,
  ...props
}: ComponentProps<"div"> & { actions?: ReactNode; stack?: boolean }) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 px-3 py-2.5",
        stack && "max-md:flex-col max-md:items-stretch max-md:gap-2",
        className
      )}
      {...props}
    >
      <div className="min-w-0 flex-1">{children}</div>
      {actions && (
        <div
          className={cn(
            "flex shrink-0 justify-end gap-2",
            stack && "max-md:*:flex-1"
          )}
        >
          {actions}
        </div>
      )}
    </div>
  )
}

/** 名称和它后面的小标记。名字是别人取的，按纯文本画、过长截断。 */
export function AccountRowName({
  id,
  name,
  badge,
  tone = "plain",
}: {
  id?: string
  name: string
  badge?: string
  tone?: "plain" | "attention" | "ok"
}) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <span
        id={id}
        dir="auto"
        className="truncate text-sm font-medium"
        title={name}
      >
        {name}
      </span>
      {badge && (
        <Badge
          variant="outline"
          className={cn(
            "h-4.5 px-1.5 text-2xs",
            tone === "attention" &&
              "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
            tone === "ok" &&
              "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          )}
        >
          {badge}
        </Badge>
      )}
    </div>
  )
}

/**
 * 名称下面那一行，放不下截断；`wrap`：整句都要看到，放不下换行。句子按自己的方向
 * 排，整行仍然跟着界面靠齐。
 */
export function AccountRowNote({
  children,
  wrap = false,
}: {
  children: ReactNode
  wrap?: boolean
}) {
  return (
    <p
      className={cn(
        "text-xs text-muted-foreground",
        wrap ? "break-words" : "truncate"
      )}
    >
      <bdi>{children}</bdi>
    </p>
  )
}

/**
 * 一行右边的操作。读屏软件念成「<这一行的名称> <按钮上的字>」，几行按钮写着同样
 * 的字也分得开；`nameId` 是名称那个元素的编号。
 */
export function AccountRowButton({
  nameId,
  className,
  ...props
}: ComponentProps<typeof Button> & { nameId?: string }) {
  const id = useId()
  return (
    <Button
      id={id}
      variant="outline"
      size="sm"
      aria-labelledby={nameId ? `${nameId} ${id}` : undefined}
      className={className}
      {...props}
    />
  )
}

/** 去门户的按钮：带「↗」，手机宽度换成短的字。 */
export function AccountPortalButton({
  label,
  shortLabel,
  ...props
}: Omit<ComponentProps<typeof AccountRowButton>, "children"> & {
  label: string
  shortLabel?: string
}) {
  const mobile = useIsMobile()
  return (
    <AccountRowButton className="min-w-36 max-md:min-w-24" {...props}>
      {mobile ? (shortLabel ?? label) : label}
      <ArrowUpRight aria-hidden="true" className="size-3.5 rtl:-scale-x-100" />
    </AccountRowButton>
  )
}
