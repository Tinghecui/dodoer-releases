"use client"

// 技能的开关，长得和 ui/switch 一样，多一个「半开」：中间一横，不靠颜色深浅。
//
// 一行（一个技能对几个智能体）和一组的开关可能半开，用 checkbox 这个角色：
// switch 没有 mixed，读屏会把它念成关着。按智能体的那种只有开关两态，还是
// switch。
//
// 正在开关的时候换成转圈，按钮留着：拿掉它，或者用 `disabled`，键盘的焦点就丢了。

import type { ComponentProps } from "react"
import { Loader2 } from "lucide-react"
import { Switch as SwitchPrimitive } from "radix-ui"

import type { SwitchMode } from "@/lib/skill-links"
import { cn } from "@/lib/utils"

export function SkillSwitch({
  mode,
  busy = false,
  className,
  onCheckedChange,
  ...props
}: Omit<
  ComponentProps<typeof SwitchPrimitive.Root>,
  "checked" | "defaultChecked" | "role"
> & { mode: SwitchMode; busy?: boolean }) {
  const partial = mode === "partial"
  return (
    <SwitchPrimitive.Root
      {...props}
      checked={mode === "on"}
      role="checkbox"
      aria-checked={partial ? "mixed" : mode === "on"}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onCheckedChange={busy ? undefined : onCheckedChange}
      className={cn(
        "inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
        mode === "off" ? "bg-muted-foreground/30" : "bg-primary",
        partial && "justify-center",
        busy && "cursor-default justify-center bg-transparent",
        className
      )}
    >
      {busy ? (
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      ) : partial ? (
        <span
          data-switch-dash
          className="pointer-events-none block h-0.5 w-3.5 rounded-full bg-background"
        />
      ) : (
        <SwitchPrimitive.Thumb
          data-slot="switch-thumb"
          className="pointer-events-none block size-4 rounded-full bg-background shadow-sm ring-0 transition-transform data-[state=checked]:translate-x-4 data-[state=unchecked]:translate-x-0.5 rtl:data-[state=checked]:-translate-x-4 rtl:data-[state=unchecked]:-translate-x-0.5"
        />
      )}
    </SwitchPrimitive.Root>
  )
}
