// 办公技能（OfficeCLI）的图标：后端给的是名字，这里换成图标。

import {
  BarChart3,
  Box,
  Clapperboard,
  ClipboardList,
  FileSpreadsheet,
  FileStack,
  FileText,
  GraduationCap,
  Presentation,
  Rocket,
  TrendingUp,
  type LucideIcon,
} from "lucide-react"

const ICON_MAP: Record<string, LucideIcon> = {
  FileStack,
  Presentation,
  Rocket,
  Clapperboard,
  Box,
  FileText,
  GraduationCap,
  ClipboardList,
  FileSpreadsheet,
  TrendingUp,
  BarChart3,
}

export function getOfficeSkillIcon(
  name: string | null | undefined
): LucideIcon {
  return (name && ICON_MAP[name]) || FileStack
}
