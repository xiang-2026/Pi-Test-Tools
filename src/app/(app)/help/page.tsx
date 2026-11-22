import HelpClient from "@/components/help/HelpClient";
import { HELP_PAGES } from "@/lib/help-content";

export default function HelpPage() {
  return <HelpClient pages={HELP_PAGES} />;
}
