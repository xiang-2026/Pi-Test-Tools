import type { Priority } from "@/lib/types";

export function PriorityBadge({ value }: { value: Priority }) {
  return <span className={`badge ${value.toLowerCase()}`}>{value}</span>;
}
