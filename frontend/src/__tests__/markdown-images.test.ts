import { describe, expect, it } from "vitest";
import { htmlImagesToMarkdown } from "../utils/markdownHtmlImages";
import { makeRepoImageResolver, repoAssetUrl } from "../utils/repoAssetUrl";

/**
 * Two reasons a README image never appeared in the project Overview: a
 * repo-relative src resolved against the app's origin, and an <img> tag that
 * milkdown's `html` node renders as literal text.
 */
describe("repoAssetUrl", () => {
  it("uses each host's own raw path", () => {
    expect(repoAssetUrl("https://github.com/acme/app.git", "main", "docs/logo.png"))
      .toBe("https://github.com/acme/app/raw/main/docs/logo.png");
    expect(repoAssetUrl("https://gitlab.com/acme/app", "dev", "docs/logo.png"))
      .toBe("https://gitlab.com/acme/app/-/raw/dev/docs/logo.png");
    expect(repoAssetUrl("https://bitbucket.org/acme/app", "main", "logo.png"))
      .toBe("https://bitbucket.org/acme/app/raw/main/logo.png");
  });

  it("treats an unknown host as self-hosted GitLab and needs an http(s) repo", () => {
    expect(repoAssetUrl("https://git.laravel42.com/web/app", "main", "./a.png"))
      .toBe("https://git.laravel42.com/web/app/-/raw/main/a.png");
    expect(repoAssetUrl("git@github.com:acme/app.git", "main", "a.png")).toBeNull();
  });
});

describe("makeRepoImageResolver", () => {
  const resolve = makeRepoImageResolver("https://github.com/acme/app", "main")!;

  it("rewrites repo-relative paths only", () => {
    expect(resolve("img/x.svg")).toBe("https://github.com/acme/app/raw/main/img/x.svg");
    expect(resolve("/img/x.svg")).toBe("https://github.com/acme/app/raw/main/img/x.svg");
    expect(resolve("https://img.shields.io/badge/a-b.svg")).toBe("https://img.shields.io/badge/a-b.svg");
    expect(resolve("//cdn.example.com/x.png")).toBe("//cdn.example.com/x.png");
    expect(resolve("data:image/png;base64,AAA")).toBe("data:image/png;base64,AAA");
  });

  it("is absent without a repository", () => {
    expect(makeRepoImageResolver(undefined, "main")).toBeUndefined();
  });
});

describe("htmlImagesToMarkdown", () => {
  it("replaces a layout-only block with its images", () => {
    expect(htmlImagesToMarkdown('<p align="center">\n  <img src="logo.png" alt="Logo">\n</p>'))
      .toBe("![Logo](logo.png)");
    expect(
      htmlImagesToMarkdown('<p><a href="x"><img src="a.svg"></a><img src=\'b.svg\' alt="B"/></p>'),
    ).toBe("![](a.svg) ![B](b.svg)");
  });

  it("keeps prose and swaps only the tag", () => {
    expect(htmlImagesToMarkdown('Built with <img src="logo.png"> love'))
      .toBe("Built with ![](logo.png) love");
  });

  it("leaves fenced code and img-less markdown untouched", () => {
    const fenced = '```html\n<img src="logo.png">\n```';
    expect(htmlImagesToMarkdown(fenced)).toBe(fenced);
    expect(htmlImagesToMarkdown("# Title\n\ntext")).toBe("# Title\n\ntext");
  });

  it("drops a tag with no src and wraps a spaced src", () => {
    expect(htmlImagesToMarkdown("<p><img></p>")).toBe("<p><img></p>");
    expect(htmlImagesToMarkdown('<p><img src="my logo.png"></p>')).toBe("![](<my logo.png>)");
  });
});
