/**
 * Rewrite HTML `<img>` tags in markdown as markdown images.
 *
 * Milkdown's commonmark `html` node is an atom whose toDOM puts the raw markup
 * in a span as TEXT (see @milkdown/preset-commonmark src/node/html.ts), so the
 * README hero pattern `<p align="center"><img src="logo.png"></p>` prints the
 * tag instead of showing the image. Converting to markdown keeps raw HTML
 * disabled — no innerHTML, no sanitizer, nothing new to get wrong.
 */

const IMG_TAG = /<img\b[^>]*>/gi;

function attr(tag: string, name: "src" | "alt"): string {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
}

function imgToMarkdown(tag: string): string {
  const src = attr(tag, "src").trim();
  if (!src) return "";
  const alt = attr(tag, "alt").replace(/[[\]]/g, "");
  // Angle brackets are the only way a markdown destination can hold a space.
  return `![${alt}](${/\s/.test(src) ? `<${src}>` : src})`;
}

function convertBlock(block: string): string {
  if (!/<img\b/i.test(block)) return block;
  const images = (block.match(IMG_TAG) ?? []).map(imgToMarkdown).filter(Boolean);
  if (!images.length) return block;
  // A block that is only layout markup around images (hero image, badge row)
  // is replaced whole: leaving `<p align="center">` behind would render it as
  // literal text. A block that also carries prose keeps its text and only has
  // the img tags swapped.
  const withoutTags = block.replace(/<[^>]*>/g, "").trim();
  if (!withoutTags) return images.join(" ");
  return block.replace(IMG_TAG, (tag) => imgToMarkdown(tag));
}

export function htmlImagesToMarkdown(markdown: string): string {
  if (!/<img\b/i.test(markdown)) return markdown;

  const out: string[] = [];
  let block: string[] = [];
  let fence: string | null = null;

  const flush = () => {
    if (block.length) out.push(convertBlock(block.join("\n")));
    block = [];
  };

  for (const line of markdown.split("\n")) {
    const f = line.match(/^ {0,3}(```+|~~~+)/);
    if (fence) {
      out.push(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      flush();
      out.push(line);
      fence = f[1];
      continue;
    }
    if (!line.trim()) {
      flush();
      out.push(line);
      continue;
    }
    block.push(line);
  }
  flush();

  return out.join("\n");
}
