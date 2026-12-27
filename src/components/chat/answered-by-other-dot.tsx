import { cn } from "@/lib/utils"

/** Cowork fork: by a model's name in the composer when the last reply came from
 *  another one (see `lib/cowork/model-switch.ts`). */
export function AnsweredByOtherDot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      data-slot="model-answered-by-other"
      className={cn("size-[7px] shrink-0 rounded-full bg-amber-500", className)}
    />
  )
}
