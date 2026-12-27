import { create } from "zustand"

// 更新日志的提示：这台服务器有没有更新日志、还有几处没看过。控制面在 `status` 和
// `summary` 里都带（`changelog: { batch, unseen }`），由 `lib/cowork/team.ts` 每次
// 问到时写进来；没有内容的机器、老控制面都没有这一项，入口就不画。

export interface ChangelogHint {
  /** 最近上线的是第几批；还没有上线过的是 0。 */
  batch: number
  unseen: number
}

interface ChangelogHintState {
  /** undefined：还不知道；null：没有更新日志。 */
  hint: ChangelogHint | null | undefined
  /**
   * 这次打开期间看过、关掉过第几批。服务器没记上也不在这次打开里再冒出来，
   * 下次打开再提示。
   */
  dismissed: number
  dismiss: (batch: number) => void
  reset: () => void
}

const INITIAL = { hint: undefined, dismissed: 0 }

export const useChangelogStore = create<ChangelogHintState>((set) => ({
  ...INITIAL,
  dismiss: (batch) => set((s) => ({ dismissed: Math.max(s.dismissed, batch) })),
  reset: () => set({ ...INITIAL }),
}))

const whole = (raw: unknown): number =>
  typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : 0

/** 从 `status`、`summary` 的原始结果里读；登录过期、没有这一项都算没有。 */
export function noteChangelogHint(raw: unknown): void {
  const value =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>).changelog
      : null
  if (!value || typeof value !== "object") {
    useChangelogStore.setState({ hint: null })
    return
  }
  const { batch, unseen } = value as Record<string, unknown>
  const next = { batch: whole(batch), unseen: whole(unseen) }
  // 30 秒问一次：没变就不换对象，画着提示的地方不用重画
  useChangelogStore.setState((s) =>
    s.hint?.batch === next.batch && s.hint.unseen === next.unseen
      ? s
      : { hint: next }
  )
}

/** 有没有更新日志；还不知道是 undefined。 */
export function useHasChangelog(): boolean | undefined {
  return useChangelogStore((s) =>
    s.hint === undefined ? undefined : s.hint !== null
  )
}

/** 要提示几处；没有、看过、关掉过都是 0。 */
export function useChangelogUnseen(): number {
  return useChangelogStore((s) =>
    s.hint && s.hint.batch > s.dismissed ? s.hint.unseen : 0
  )
}
