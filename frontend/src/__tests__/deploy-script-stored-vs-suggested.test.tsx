import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * The editor seeded BOTH its content and its "unchanged" comparison from the
 * platform template, so a project with nothing stored showed a full Laravel
 * script — `php artisan migrate --force` included — with Save disabled, while
 * the deploy logged "no migration command is configured". The template is a
 * suggestion; only a stored value may read as configuration.
 */
const projectsApi = vi.hoisted(() => ({
  getPushToDeploy: vi.fn(),
  update: vi.fn(),
  get: vi.fn(),
  enablePushToDeploy: vi.fn(),
  disablePushToDeploy: vi.fn(),
}));
vi.mock("@/services/projects", () => ({ projectsApi }));
vi.mock("@/context/useToast", () => ({
  useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn() }),
}));
// CodeMirror is not what these assert, and a textarea can be typed into.
vi.mock("@/components/CodeEditor", () => ({
  default: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea aria-label="Deploy script" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const DeploymentsSection = (await import("../pages/ProjectDetail/settings/DeploymentsSection")).default;

const project = (settings: Record<string, unknown>) =>
  ({ id: "p1", name: "app", platform: "laravel", branch: "main", settings }) as never;

function renderSection(settings: Record<string, unknown>) {
  return render(<DeploymentsSection project={project(settings)} canManage onProjectUpdate={vi.fn()} />);
}

describe("DeploymentsSection — deploy script", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    projectsApi.getPushToDeploy.mockResolvedValue({ pushToDeploy: false, hookUrl: "/hook", canDeploy: true });
    projectsApi.update.mockImplementation((_id: string, body: { settings: Record<string, unknown> }) =>
      Promise.resolve(project(body.settings)),
    );
  });

  it("says nothing is stored, and offers to save the suggestion", async () => {
    renderSection({});

    expect(await screen.findByText(/Nothing is stored for this project/)).toBeInTheDocument();
    // The suggestion is still shown — it is useful — but as something to save.
    const editor = screen.getByLabelText("Deploy script") as HTMLTextAreaElement;
    expect(editor.value).toContain("php artisan migrate --force");
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("saves what the editor holds", async () => {
    const user = userEvent.setup();
    renderSection({});

    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(projectsApi.update).toHaveBeenCalledTimes(1));
    const [, body] = projectsApi.update.mock.calls[0] as [string, { settings: { deployScript: string } }];
    expect(body.settings.deployScript).toContain("php artisan migrate --force");
  });

  it("respects a stored empty script as a deliberate 'run nothing'", async () => {
    // Clearing the editor and saving stores "". That is not the same as never
    // having configured one, and a truthiness check would put the template —
    // migrations included — back in front of someone who removed it on purpose.
    renderSection({ deployScript: "" });

    await waitFor(() => expect(projectsApi.getPushToDeploy).toHaveBeenCalled());
    const editor = screen.getByLabelText("Deploy script") as HTMLTextAreaElement;
    expect(editor.value).toBe("");
    expect(screen.queryByText(/Nothing is stored for this project/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("is quiet when a script is stored, until it is edited", async () => {
    const user = userEvent.setup();
    renderSection({ deployScript: "php artisan migrate --force" });

    await waitFor(() => expect(projectsApi.getPushToDeploy).toHaveBeenCalled());
    expect(screen.queryByText(/Nothing is stored for this project/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("Deploy script"), "\nphp artisan storage:link");
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });
});
