import SettingsPage from "@/components/settings/SettingsPage";
import { isSettingsSectionId } from "@/lib/settings-sections";

export const dynamic = "force-dynamic";

// 系统设置整页：支持 ?section=<id> 直达分区（如生产页「模型设置」→ /settings?section=model）。
export default async function SettingsRoute({ searchParams }: { searchParams: Promise<{ section?: string }> }) {
  const { section } = await searchParams;
  return <SettingsPage initialSection={isSettingsSectionId(section) ? section : "model"} />;
}
