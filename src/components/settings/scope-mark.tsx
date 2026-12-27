"use client"

// 设置里改一项影响到谁（2026-12-24）：标题行最右边的一个小图标，只有三种。
// - device：电脑（手机上画手机），只在手里这台设备上算数；
// - account：自己名字的首字，存在服务器上，换一台设备也跟着；
// - others：叠在一起的几个同事，改了别人也受影响。
// 图标不带字，鼠标停上去、键盘走到、手机上点一下都会出来一句话，读屏读的也是
// 它。大小、颜色都定在这里，各页只说自己是哪一种。
//
// 只用本机的桌面 app 不画：什么都在这一台电脑上，没有别处可分。

import { useRef, useState, type ReactNode } from "react"
import { Laptop, Smartphone, UserRound } from "lucide-react"
import { useTranslations } from "next-intl"

import { useSettingsTarget } from "@/components/settings/settings-scope"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip"
import { useHideDesktopOnly } from "@/hooks/use-hide-desktop-only"
import { useCoworkIdentity } from "@/lib/cowork/identity"
import { dataIsOnServer } from "@/lib/settings-scope"
import { cn } from "@/lib/utils"

export type ScopeMarkKind = "device" | "account" | "others"

/** 名字的第一个字（按字符算，不会把表情或汉字切成半个）；没有名字是空的。 */
function initial(name: string | undefined): string {
  return Array.from(name?.trim() ?? "")[0]?.toLocaleUpperCase() ?? ""
}

const AVATAR =
  "inline-flex shrink-0 items-center justify-center rounded-full text-white"
const AVATAR_SIZE = "size-4.75 text-3xs leading-none font-bold"
// 后一个圆压住前一个：前一个照着后一个的位置缺一块，中间留一条透空的缝。缝不
// 描成页面的底色，标记落在卡片上、选中的菜单行上时不会多出一圈。数字按「圆的
// 直径」算：19px 的叠 3px、12px 的叠 5px，缝都是 1.5px；从右往左的语言镜像。
const OVERLAP =
  "not-first:-ms-0.75 not-last:[mask-image:radial-gradient(57.9%_57.9%_at_134.2%_50%,transparent_96%,#000)] rtl:not-last:[mask-image:radial-gradient(57.9%_57.9%_at_-34.2%_50%,transparent_96%,#000)]"
const OVERLAP_IN_MENU =
  "not-first:-ms-1.25 not-last:[mask-image:radial-gradient(62.5%_62.5%_at_108.3%_50%,transparent_94%,#000)] rtl:not-last:[mask-image:radial-gradient(62.5%_62.5%_at_-8.3%_50%,transparent_94%,#000)]"
// 同事的两种颜色都不是自己那种蓝；白字压在上面对比度都过 4.5
const COLLEAGUE_COLORS = ["bg-[#b85c00]", "bg-[#0b7f57]"]

function AccountGlyph() {
  const { identity } = useCoworkIdentity(false)
  const letter = initial(identity?.displayName)
  return (
    <span className={cn(AVATAR, AVATAR_SIZE, "bg-[#2f6fde]")}>
      {letter || <UserRound className="size-3" />}
    </span>
  )
}

/** `people`：真的同事（不算自己），还不知道时是空的。总是至少两个圆，不会和
 *  「自己一个」弄混。 */
function OthersGlyph({ people }: { people: readonly string[] }) {
  const more = people.length - COLLEAGUE_COLORS.length
  return (
    <span className="inline-flex items-center">
      {COLLEAGUE_COLORS.map((color, index) => (
        <span key={color} className={cn(AVATAR, AVATAR_SIZE, OVERLAP, color)}>
          {initial(people[index])}
        </span>
      ))}
      {more > 0 && (
        <span
          className={cn(
            AVATAR,
            AVATAR_SIZE,
            OVERLAP,
            "w-auto min-w-4.75 bg-neutral-200 px-0.5 text-neutral-700 dark:bg-neutral-600 dark:text-neutral-50"
          )}
        >
          {/* 从右往左的语言里也写成「+3」，不翻成「3+」；只管这几个字，写在圆上
              的话叠的方向也跟着反 */}
          <bdi dir="ltr">+{more}</bdi>
        </span>
      )}
    </span>
  )
}

function Glyph({
  kind,
  people,
}: {
  kind: ScopeMarkKind
  people: readonly string[]
}) {
  const phone = useHideDesktopOnly()
  if (kind === "account") return <AccountGlyph />
  if (kind === "others") return <OthersGlyph people={people} />
  const Icon = phone ? Smartphone : Laptop
  return <Icon className="size-4.5 text-muted-foreground" />
}

/** 这个窗口画不画标记：网页版和连着服务器的桌面窗口才画 */
function useScopeMarksDrawn(): boolean {
  return dataIsOnServer(useSettingsTarget())
}

export function ScopeMark({
  kind,
  people = [],
  side = "top",
  className,
}: {
  kind: ScopeMarkKind
  /** 只有 `others` 用：受影响的同事叫什么，不算自己 */
  people?: readonly string[]
  /** 那句话往哪边弹；标记正上方就是名字的地方（表头）往下 */
  side?: "top" | "bottom"
  className?: string
}) {
  const t = useTranslations("SettingsShell.scopeMark")
  const drawn = useScopeMarksDrawn()
  const [open, setOpen] = useState(false)
  // 这一下是拿什么按的、按下去之前开没开；键盘的「点击」前面没有按下
  const press = useRef<{ mouse: boolean; wasOpen: boolean } | null>(null)
  const button = useRef<HTMLButtonElement | null>(null)
  if (!drawn) return null

  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            ref={button}
            type="button"
            data-scope-mark={kind}
            aria-label={t(kind)}
            // 说明和名字是同一句，不让读屏念两遍
            aria-describedby={undefined}
            // 看着不到 20px，能按的地方四周各放宽 8px
            className={cn(
              "relative inline-flex h-5 shrink-0 cursor-help items-center rounded-full outline-none before:absolute before:-inset-2 focus-visible:ring-2 focus-visible:ring-ring/50",
              className
            )}
            // Radix 的提示按下就关、手指点了不开：两样都自己来。手指点一下开、
            // 再点一下关；鼠标停着时按不按都开着。
            onPointerDown={(event) => {
              event.preventDefault()
              press.current = {
                mouse: event.pointerType === "mouse",
                wasOpen: open,
              }
            }}
            onClick={(event) => {
              event.preventDefault()
              const from = press.current ?? { mouse: false, wasOpen: open }
              press.current = null
              setOpen(from.mouse || !from.wasOpen)
            }}
          >
            <span aria-hidden="true" className="inline-flex">
              <Glyph kind={kind} people={people} />
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent
          side={side}
          sideOffset={4}
          // 手机上标记挨着屏幕右边，别让那句话贴到边上
          collisionPadding={8}
          // 按的是图标自己，开还是关由上面的点击说了算
          onPointerDownOutside={(event) => {
            if (button.current?.contains(event.target as Node))
              event.preventDefault()
          }}
        >
          {t(kind)}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/**
 * 菜单里那一种：小一号、没有字的两个圆，靠在那一行的最右边。它在菜单按钮
 * 里面，自己不是按钮；读屏把那句话接在页名后面念。手机上点的是那一行，进去
 * 以后页标题旁的标记能点。
 */
export function ScopeMarkInMenu() {
  const t = useTranslations("SettingsShell.scopeMark")
  const drawn = useScopeMarksDrawn()
  if (!drawn) return null
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            role="img"
            data-scope-mark="others"
            aria-label={t("others")}
            aria-describedby={undefined}
            className="ms-auto inline-flex shrink-0 items-center"
          >
            {COLLEAGUE_COLORS.map((color) => (
              <span
                key={color}
                className={cn(AVATAR, "size-3", OVERLAP_IN_MENU, color)}
              />
            ))}
          </span>
        </TooltipTrigger>
        <TooltipContent side="right" sideOffset={4}>
          {t("others")}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

/**
 * 标题那一行：左边是标题（连同它下面的说明），右边依次是这一行原有的按钮和
 * 标记。标记总在最右边。
 */
export function ScopeMarkLine({
  kind,
  people,
  children,
  className,
}: {
  kind: ScopeMarkKind
  people?: readonly string[]
  children: ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        "flex items-start gap-3 [&>:first-child]:me-auto [&>:first-child]:min-w-0",
        className
      )}
    >
      {children}
      <ScopeMark kind={kind} people={people} />
    </div>
  )
}
