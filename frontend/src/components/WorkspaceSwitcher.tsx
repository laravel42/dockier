import { useEffect } from "react";
import { Link } from "react-router-dom";
import { CheckIcon, ChevronDownIcon, LayersIcon } from "lucide-react";
import { useAsyncData } from "../hooks/useAsyncData";
import { workspacesApi, switchWorkspace } from "../services/workspaces";
import { getWorkspaceId, setWorkspaceId } from "../services/session";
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
  const { data: workspaces } = useAsyncData(() => workspacesApi.list(), []);
  const list = workspaces ?? [];
  const stored = getWorkspaceId();
  const active = list.find((w) => w.id === stored) ?? list.find((w) => w.isDefault) ?? list[0] ?? null;

  // A stored id that no longer exists (the workspace was deleted, or the user
  // switched tenant) would make every project request answer "Workspace not
  // found". Repoint storage at the fallback and reload once so the page the
  // user is looking at refetches in a workspace that exists.
  useEffect(() => {
    if (!stored || list.length === 0 || !active) return;
    if (active.id !== stored) {
      setWorkspaceId(active.id);
      window.location.reload();
    }
  }, [stored, list.length, active]);

  if (!active) return null;

  const items = (
    <>
      <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Workspace</DropdownMenuLabel>
      {list.map((workspace) => (
        <DropdownMenuItem
          key={workspace.id}
          onSelect={() => {
            onNavigate?.();
            if (workspace.id !== active.id) switchWorkspace(workspace.id);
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
    </>
  );

  const triggerCls =
    variant === "drawer"
      ? "flex w-full items-center justify-between gap-2 rounded-md px-4 py-3 text-base font-medium text-foreground hover:bg-card"
      : "flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-card hover:text-foreground";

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
        {items}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
