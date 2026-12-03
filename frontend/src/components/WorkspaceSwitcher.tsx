import { Link } from "react-router-dom";
import { CheckIcon, ChevronDownIcon, LayersIcon } from "lucide-react";
import { useWorkspaces } from "../context/WorkspaceContext";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/DropdownMenu";

interface Props {
  /** Full-width rows for the mobile drawer instead of the navbar dropdown. */
  variant?: "navbar" | "drawer";
  onNavigate?: () => void;
}

/**
 * Active-workspace switcher, sitting beside the logo.
 *
 * Shown even when the organization has a single workspace — every account has
 * exactly one after the 0098 backfill, and hiding the control until a second
 * one exists would leave no way to discover the feature.
 */
export default function WorkspaceSwitcher({ variant = "navbar", onNavigate }: Props) {
  const { workspaces, active, switchTo } = useWorkspaces();

  if (!active) return null;

  const triggerCls =
    variant === "drawer"
      ? "flex w-full items-center justify-between gap-2 rounded-md px-4 py-3 text-base font-medium text-foreground hover:bg-card"
      : "flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={triggerCls} aria-label={`Workspace: ${active.name}`}>
          {/* Capped so a long workspace name cannot push the centred navigation out of the navbar. */}
          <span className={variant === "drawer" ? "truncate" : "max-w-40 truncate"}>{active.name}</span>
          <ChevronDownIcon className="size-4 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Workspace</DropdownMenuLabel>
        {workspaces.map((workspace) => (
          <DropdownMenuItem
            key={workspace.id}
            onSelect={() => {
              onNavigate?.();
              switchTo(workspace.id);
            }}
          >
            <CheckIcon className={`size-4 ${workspace.id === active.id ? "opacity-100" : "opacity-0"}`} />
            <span className="truncate">{workspace.name}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/settings?tab=workspaces" onClick={onNavigate}>
            <LayersIcon className="size-4" />
            <span>Manage workspaces</span>
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
