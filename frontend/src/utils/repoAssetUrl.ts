/**
 * Resolve a README-relative asset path (`docs/logo.png`, `./img/x.svg`) against
 * the repository it came from. A markdown viewer resolves such a path against
 * the app's own origin, so every relative image in a README 404s.
 *
 * Host branching mirrors `findingSourceUrl` in pages/ScanDetail/utils/scanPaths:
 * anything that is not GitHub or Bitbucket is treated as GitLab, which covers
 * self-hosted instances. The web `/raw/` path is used rather than
 * raw.githubusercontent.com so GitHub Enterprise hosts work too.
 *
 * shortcut: only public repositories render — a private repo's raw URL needs
 * credentials the browser does not send. Upgrade to a backend image proxy that
 * reuses the git connection's token if private repos need it.
 */
export function repoAssetUrl(repository: string, branch: string, path: string): string | null {
  const base = repository.replace(/\.git$/, "").replace(/\/$/, "");
  if (!/^https?:\/\//i.test(base)) return null;
  const ref = branch || "main";
  const clean = path.replace(/^\.?\//, "");
  if (!clean) return null;
  if (/github/i.test(base)) return `${base}/raw/${ref}/${clean}`;
  if (/bitbucket/i.test(base)) return `${base}/raw/${ref}/${clean}`;
  return `${base}/-/raw/${ref}/${clean}`;
}

/**
 * Image URL resolver for `MarkdownViewer`. Absolute, protocol-relative and
 * inline (`data:`) sources are passed through untouched — badges already work;
 * it is the repo-relative ones that need rewriting.
 */
export function makeRepoImageResolver(
  repository: string | undefined,
  branch: string | undefined,
): ((url: string) => string) | undefined {
  if (!repository) return undefined;
  return (url: string) => {
    if (!url || /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url)) return url;
    return repoAssetUrl(repository, branch ?? "main", url) ?? url;
  };
}
