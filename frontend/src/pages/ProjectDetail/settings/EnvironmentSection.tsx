import { envApi } from "@/services/env";
import type { Project } from "@/types";
import { useRevealableEditor } from "@/hooks/useRevealableEditor";
import Spinner from "@/components/Spinner";
import Button from "@/components/ui/Button";
import CodeEditor from "@/components/CodeEditor";
import { EyeIcon } from "lucide-react";
import { SectionTitle } from "./shared";
import SettingsCard from "./SettingsCard";

interface Props {
  project: Project;
  canManage: boolean;
}

export default function EnvironmentSection({ project, canManage }: Props) {
  const {
    content, setContent, loading, revealed, hasChanges,
    saving, saved, handleReveal, handleSave, reset,
  } = useRevealableEditor(
    {
      getMasked: () => envApi.getMasked(project.id),
      reveal: () => envApi.reveal(project.id),
      save: (c) => envApi.save(project.id, c),
    },
    [project.id],
    {
      revealErrorMessage: "Failed to reveal environment variables",
      saveErrorMessage: "Failed to save environment file",
    },
  );

  return (
    <div className="flex flex-col gap-6">
      <SectionTitle
        title="Environment"
        description="The variables your application is deployed with. Dockier stores them and writes them into the deploy, so a change takes effect on the next one."
      />

      <SettingsCard padded>
        <div className="mb-3">
          <p className="text-sm font-semibold text-text">Environment variables</p>
          <p className="text-xs text-text-muted mt-0.5">Your application's environment variables.</p>
          {/* Replaces the Composer and npm credential sections, which stored nothing:
              a build here runs in a container with no persistent home to hold an
              auth.json, so a private registry is reached through these variables. */}
          <p className="text-xs text-text-muted mt-1">
            Private package registries go here too: Composer reads{" "}
            <code className="rounded border border-border/50 bg-background px-1 py-0.5 font-mono">COMPOSER_AUTH</code>{" "}
            as JSON, and an <code className="rounded border border-border/50 bg-background px-1 py-0.5 font-mono">.npmrc</code>{" "}
            in your repository can reference a token defined here.
          </p>
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Spinner className="size-4" />
          </div>
        ) : (
          <div className="relative">
            <div className={!revealed ? "blur-sm select-none pointer-events-none" : ""}>
              <CodeEditor
                value={content}
                onChange={revealed ? setContent : () => {}}
                height="280px"
                placeholder="# Add your environment variables here&#10;APP_ENV=production&#10;DB_HOST=127.0.0.1"
              />
            </div>
            {!revealed && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 z-10">
                <p className="text-sm text-text-muted font-medium">
                  Environment variables should not be shared publicly.
                </p>
                <Button variant="outline" onClick={() => void handleReveal()}>
                  <EyeIcon className="size-3.5" />
                  Reveal
                </Button>
              </div>
            )}
          </div>
        )}

        {revealed && canManage && hasChanges && (
          <div className="mt-3 flex items-center gap-3">
            <Button variant="primary" size="sm" onClick={() => void handleSave()} loading={saving}>
              Save
            </Button>
            <Button variant="ghost" size="sm" onClick={reset}>
              Reset
            </Button>
            {saved && <span className="text-xs text-success-500 font-medium">Saved</span>}
          </div>
        )}
      </SettingsCard>

    </div>
  );
}
