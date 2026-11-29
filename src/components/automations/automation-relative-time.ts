import { relativeUnits } from "@/components/conversations/sidebar-conversation-grouping"

// Compact relative time ("刚刚"/"5分钟" in Chinese, "now"/"5m" elsewhere) in
// the sidebar's words for the interface `locale` (`useLocale()`). The rounding
// stays this page's own: the nearest unit, under 45 seconds is "now" (#1653
// upstream). Absolute time rides in the title attr.
export function formatRelative(
  iso: string | null,
  now: number,
  locale?: string
): string {
  if (!iso) return "—"
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return "—"
  const sec = Math.max(0, Math.round((now - ts) / 1000))
  if (sec < 45) return relativeUnits(locale).now
  return roundedUnit(Math.round(sec / 60), locale)
}

// Forward-looking sibling of formatRelative ("5分钟" / "5m"; the caller's
// `nextIn` adds "后运行" / "in") for the next run. Floors at one minute so an
// imminent run never renders as "0m".
export function formatRelativeFuture(
  iso: string | null,
  now: number,
  locale?: string
): string {
  if (!iso) return "—"
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return "—"
  const sec = Math.max(0, Math.round((ts - now) / 1000))
  return roundedUnit(Math.max(1, Math.round(sec / 60)), locale)
}

function roundedUnit(min: number, locale?: string): string {
  const u = relativeUnits(locale)
  if (min < 60) return `${min}${u.m}`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}${u.h}`
  const day = Math.round(hr / 24)
  if (day < 30) return `${day}${u.d}`
  const mo = Math.round(day / 30)
  if (mo < 12) return `${mo}${u.mo}`
  return `${Math.round(mo / 12)}${u.y}`
}
