import type { SiteStatus } from "@/types/dashboard";
import { STATUS_CONFIG } from "@/lib/constants";

interface BadgeProps {
  /** Usually a SiteStatus, but Mongo rows can carry others (trashed sites are `deleted`). */
  status: SiteStatus | string;
}

const NEUTRAL_STATUS = {
  color: "text-gray-700 dark:text-gray-300",
  bgColor: "bg-gray-100 dark:bg-gray-500/20",
};

export function StatusBadge({ status }: BadgeProps): React.ReactElement {
  // An unknown status must not crash the page (the Trash page did, 2026-12-07).
  const known = STATUS_CONFIG[status as SiteStatus] as (typeof STATUS_CONFIG)[SiteStatus] | undefined;
  const label = status ? status.charAt(0).toUpperCase() + status.slice(1) : "Unknown";
  const config = known ?? { ...NEUTRAL_STATUS, label };
  return (
    <span
      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${config.color} ${config.bgColor}`}
    >
      {config.label}
    </span>
  );
}

interface GenericBadgeProps {
  label: string;
  variant?: "default" | "success" | "warning" | "error" | "info";
}

const VARIANT_STYLES: Record<string, string> = {
  default: "text-gray-700 dark:text-gray-300 bg-gray-500/20",
  success: "text-green-700 dark:text-green-300 bg-green-500/20",
  warning: "text-yellow-700 dark:text-yellow-300 bg-yellow-500/20",
  error: "text-red-700 dark:text-red-300 bg-red-500/20",
  info: "text-cyan bg-cyan/20",
};

export function Badge({
  label,
  variant = "default",
}: GenericBadgeProps): React.ReactElement {
  return (
    <span
      className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold ${VARIANT_STYLES[variant]}`}
    >
      {label}
    </span>
  );
}
