import { useEffect, useRef, useState } from "react";
import type { Project } from "@/types";
import { typePageDesc, typePageTitle } from "@/utils/styles";
import { usePermissions } from "@/context/PermissionsContext";
import ProjectAvatar from "@/components/ProjectAvatar";
import { SquarePenIcon } from "lucide-react";

interface Props {
  project: Project;
  siteUrl?: string;
  repoFaviconUrl?: string;
  onNameSave: (name: string) => Promise<void>;
  nameSaving?: boolean;
  nameError?: string;
  /** A deploy is running right now. */
  liveDeploy?: boolean;
}

export default function ProjectHeader({
  project,
  siteUrl,
  repoFaviconUrl,
  onNameSave,
  nameSaving = false,
  nameError = "",
  liveDeploy = false,
}: Props) {
  const { has, isOwner } = usePermissions();
  const canEditName = isOwner || has("project:manage");
  const isTemplate = project.sourceType === "template";

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(project.name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) setDraft(project.name);
  }, [project.name, editing]);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
  }, [editing]);

  const startEditing = () => {
    if (!canEditName || nameSaving) return;
    setDraft(project.name);
    setEditing(true);
  };

  const cancelEditing = () => {
    setDraft(project.name);
    setEditing(false);
  };

  const commitName = async () => {
    const trimmed = draft.trim();
    if (!trimmed) {
      setDraft(project.name);
      setEditing(false);
      return;
    }
    if (trimmed === project.name) {
      setEditing(false);
      return;
    }
    try {
      await onNameSave(trimmed);
      setEditing(false);
    } catch {
      /* nameError shown via props */
    }
  };

  return (
    <div className="mb-8 flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
      <div className="flex items-center gap-3 min-w-0">
        <ProjectAvatar project={project} size="lg" siteUrl={siteUrl} repoFaviconUrl={repoFaviconUrl} />
        <div className="min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            {editing ? (
              <input
                ref={inputRef}
                type="text"
                value={draft}
                disabled={nameSaving}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={() => { void commitName(); }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void commitName();
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    cancelEditing();
                  }
                }}
                /*
                  Match the <h1> exactly so the text does not resize on edit: the
                  h1's size comes from an unlayered `h1` base rule (22px / 1.02),
                  which beats typePageTitle's text-xl — so set those values here
                  rather than reuse typePageTitle. rounded-none removes the focus
                  ring's border-radius so the bottom border stays a straight line.
                */
                /*
                  Pin the height to the h1's exact box — line-height (1.375rem ×
                  1.02) + pb-0.5 + 1px border — because a bare <input> reserves
                  more line-box height than an <h1> with the same font, which
                  would make it taller and shift the layout on edit.
                */
                style={{ height: "calc(1.375rem * 1.02 + 0.125rem + 1px)" }}
                className="box-border min-w-0 max-w-md rounded-none border-b border-primary-500 bg-transparent pb-0.5 font-display text-[1.375rem] font-semibold leading-[1.02] tracking-[-0.035em] text-foreground outline-none"
                aria-label="Project name"
              />
            ) : (
              <div className="flex items-center gap-1.5 min-w-0 group">
                {/*
                  Reserve the edit input's bottom border + padding here (as a
                  transparent border) so entering edit mode only changes the
                  border colour, never the box height — no layout shift of the
                  "Created" line or the avatar below/beside it.
                */}
                <h1 className={`${typePageTitle} truncate border-b border-transparent pb-0.5`}>{project.name}</h1>
                {liveDeploy && (
                  /*
                    Beside the name, not inside the deploy panel: the point is that
                    it is visible from any tab. aria-live announces the transition
                    once; the dot alone would be colour-only.
                  */
                  <span
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-primary-500/40 bg-primary-500/10 px-2 py-0.5 text-xs font-medium text-primary-500"
                    aria-live="polite"
                  >
                    <span className="relative flex size-1.5">
                      <span className="absolute inline-flex size-full animate-ping rounded-full bg-primary-500 opacity-75" />
                      <span className="relative inline-flex size-1.5 rounded-full bg-primary-500" />
                    </span>
                    Deploying
                  </span>
                )}
                {canEditName && (
                  <button
                    type="button"
                    onClick={startEditing}
                    disabled={nameSaving}
                    className="p-1 rounded-md text-text-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-text hover:bg-secondary-50 transition-all shrink-0 disabled:opacity-50"
                    aria-label="Edit project name"
                  >
                    <SquarePenIcon className="size-4" />
                  </button>
                )}
              </div>
            )}
            {isTemplate && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-sm bg-primary-500/30 text-primary-600 text-xs font-medium">
                Template
              </span>
            )}
          </div>
          <p className={typePageDesc}>Created {new Date(project.createdAt).toLocaleDateString()}</p>
          {(nameSaving || nameError) && (
            <p className={typePageDesc}>
              {nameSaving && <span className="text-primary-500">Saving…</span>}
              {nameError && <span className="text-danger-ink">{nameError}</span>}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
