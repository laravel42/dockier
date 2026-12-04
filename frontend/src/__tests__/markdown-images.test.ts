import { describe, expect, it } from "vitest";
import { htmlImagesToMarkdown } from "../utils/markdownHtmlImages";

/**
 * An <img> tag is rendered as literal text by milkdown's `html` node, so a
 * markdown document that lays images out in HTML showed none of them.
 *
 * The sibling repo-relative-src case (repoAssetUrl) went with the project
 * Overview's README view, which the project-centric IA removed.
 */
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
