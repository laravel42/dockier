import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

/**
 * Pointing a project at a monorepo subdirectory.
 *
 * The field was an uncontrolled `defaultValue` input nothing read, next to a
 * "Web directory" one defaulting to Forge's `current/public`. It saves now, and
 * the payload is what matters: only `settings.rootDirectory` goes out, because
 * `updateProject` merges settings and this screen knows nothing about the other
 * keys in there.
 */
const net = vi.hoisted(() => ({ update: vi.fn(), listTags: vi.fn(), listProjectTags: vi.fn() }));
vi.mock("@/services/projects", () => ({
  projectsApi: { update: net.update, listTags: net.listTags, listProjectTags: net.listProjectTags },
}));
vi.mock("@/context/WorkspaceContext", () => ({ useWorkspaces: () => ({ workspaces: [], switchTo: vi.fn() }) }));
vi.mock("@/context/useToast", () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }));
vi.mock("../pages/ProjectDetail/settings/TagPicker", () => ({ default: () => null }));
vi.mock("../pages/ProjectDetail/settings/GitSettings", () => ({
  default: () => null,
  GitRepositoryModal: () => null,
}));

const GeneralSection = (await import("../pages/ProjectDetail/settings/GeneralSection")).default;

const project = {
  id: "p1",
  name: "Acme Site",
  repository: "https://github.com/acme/site",
  branch: "main",
  platform: "astro",
  settings: {} as Record<string, unknown>,
};

describe("project root directory", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    net.update.mockResolvedValue({ id: "p1", name: "Acme Site", settings: {} });
  });

  it("offers nothing to save until the field changes", () => {
    render(<GeneralSection project={project as never} canManage />);

    expect(screen.getByLabelText("Root directory")).toHaveValue("");
    expect(screen.queryByRole("button", { name: /save/i })).toBeNull();
  });

  it("saves the subdirectory, and nothing else", async () => {
    const user = userEvent.setup();
    render(<GeneralSection project={project as never} canManage />);

    await user.type(screen.getByLabelText("Root directory"), "apps/web");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() =>
      expect(net.update).toHaveBeenCalledWith("p1", { settings: { rootDirectory: "apps/web" } }),
    );
  });

  it("lets a monorepo project go back to building from the repository root", async () => {
    const user = userEvent.setup();
    render(<GeneralSection project={{ ...project, settings: { rootDirectory: "apps/web" } } as never} canManage />);

    await user.clear(screen.getByLabelText("Root directory"));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(net.update).toHaveBeenCalledWith("p1", { settings: { rootDirectory: "" } }));
  });

  it("reverts to the stored value on Reset", async () => {
    const user = userEvent.setup();
    render(<GeneralSection project={{ ...project, settings: { rootDirectory: "apps/web" } } as never} canManage />);

    await user.clear(screen.getByLabelText("Root directory"));
    await user.click(screen.getByRole("button", { name: /reset/i }));

    expect(screen.getByLabelText("Root directory")).toHaveValue("apps/web");
    expect(net.update).not.toHaveBeenCalled();
  });

  it("is read-only without project:manage", () => {
    render(<GeneralSection project={project as never} canManage={false} />);

    expect(screen.getByLabelText("Root directory")).toBeDisabled();
  });
});
