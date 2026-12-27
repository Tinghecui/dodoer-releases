import { SettingsRedirect } from "@/components/settings/settings-redirect"

/** 「模型供应商」是「智能体」页的第二个标签（2026-12-25 起） */
export default function SettingsModelProvidersPage() {
  return <SettingsRedirect to="/settings/agents" tab="providers" />
}
