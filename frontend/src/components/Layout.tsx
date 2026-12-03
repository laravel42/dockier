import { Suspense } from "react";
import { Outlet } from "react-router-dom";
import TopNavbar from "./TopNavbar";
import ErrorBoundary from "./ErrorBoundary";
import { useWorkspaces } from "../context/WorkspaceContext";

export default function Layout() {
  const { epoch } = useWorkspaces();

  return (
    <div className="flex min-h-screen flex-col">
      <a
        href="#main-content"
        className="sr-only rounded-md border border-border bg-card px-3 py-2 text-ui font-medium text-foreground focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50"
      >
        Skip to content
      </a>
      <TopNavbar />

      {/* tabIndex -1 so the skip link lands focus in main rather than only scrolling to it. */}
      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto w-full max-w-[1600px] flex-1 overflow-auto px-4 py-5 sm:px-6 lg:px-8"
      >
        <div className="w-full min-w-0">
          <ErrorBoundary title="This page encountered an error">
            {/* Keeps the navbar on screen while a lazy page chunk loads; the page's own skeletons take over. */}
            {/* Keyed on the workspace switch counter: the pages keep their data in
                component state and none of them list the workspace in their fetch
                deps, so a switch has to remount them to refetch. Cheaper than the
                document reload this replaced, and the only reason the key exists —
                it does not change on first load. */}
            <Suspense key={`ws-${epoch}`} fallback={null}>
              <Outlet />
            </Suspense>
          </ErrorBoundary>
        </div>
      </main>
    </div>
  );
}
