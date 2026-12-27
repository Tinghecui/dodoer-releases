import { LegacySkillsRedirect } from "@/components/settings/legacy-skills-redirect"

// 这一页并进了「设置 → 技能」，留着只为旧地址还能打开。
export default function SettingsLegacySkillsPage() {
  return <LegacySkillsRedirect />
}
