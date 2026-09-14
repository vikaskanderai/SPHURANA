import { Circle } from "lucide-react";
import { badgeCls, badgeLabel, changeBadgeCls } from "../lib/ui";

export function Badge({ state }) {
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-sm ${badgeCls[state]}`}>
      <Circle size={7} fill="currentColor" strokeWidth={0} />{badgeLabel[state]}
    </span>
  );
}

export function ChangeBadge({ change }) {
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-sm ${changeBadgeCls[change]}`}>
      <Circle size={7} fill="currentColor" strokeWidth={0} />{change}
    </span>
  );
}
