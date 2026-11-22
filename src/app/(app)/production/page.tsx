import { Suspense } from "react";
import ProductionClient from "@/components/production/ProductionClient";
import { getProdIntro, listTasks } from "@/lib/queries";

export const dynamic = "force-dynamic";

export default function ProductionPage() {
  const tasks = listTasks();
  const intro = getProdIntro();
  return (
    <Suspense fallback={null}>
      <ProductionClient tasks={tasks} intro={intro} />
    </Suspense>
  );
}
