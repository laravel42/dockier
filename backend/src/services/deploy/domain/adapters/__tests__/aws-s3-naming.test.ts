import { describe, expect, it, vi } from "vitest";

// aws-s3 imports provider-credentials, which pulls in the Supabase client and
// reads config at module load. Stub it — these are pure-function tests.
vi.mock("../../../../../lib/provider-credentials.js", () => ({
  toAwsCredentials: vi.fn(() => ({ accessKeyId: "", secretAccessKey: "" })),
}));

const { staticSiteBucketName, templateBucketName, looksLikeSpa, notFoundBehaviourFor, cacheControlFor } = await import("../aws-s3.js");

const ACCOUNT = "251486138355"; // 12 digits, as AWS account ids always are

/**
 * S3 bucket naming for static sites.
 *
 * Two properties matter and neither is obvious from reading the call site:
 *
 * 1. STABILITY. `destroy()` recomputes the bucket name to delete it, and the
 *    CloudFormation origin points at it. Anything per-deploy in the name (a
 *    deployment id, a commit sha) would create a new bucket every deploy,
 *    orphan the previous one, and leave teardown deleting the wrong thing.
 *
 * 2. THE `dockier-` PREFIX. Bucket names are globally unique across all of AWS,
 *    so the account id is what stops a generic repo name colliding with a
 *    stranger's bucket. It also lets the tenant IAM policy scope S3 to
 *    `arn:aws:s3:::dockier-*` instead of a wildcard matching unrelated buckets.
 */
describe("staticSiteBucketName", () => {
  it("is namespaced and account-scoped", () => {
    expect(staticSiteBucketName(ACCOUNT, "web-inky")).toBe("dockier-251486138355-web-inky-static");
  });

  it("is stable for the same account and repo", () => {
    const a = staticSiteBucketName(ACCOUNT, "web-inky");
    const b = staticSiteBucketName(ACCOUNT, "web-inky");
    expect(a).toBe(b);
  });

  it("differs per account, so two tenants deploying the same repo do not collide", () => {
    expect(staticSiteBucketName("111111111111", "site")).not.toBe(
      staticSiteBucketName("222222222222", "site"),
    );
  });

  it("differs per repo within an account", () => {
    expect(staticSiteBucketName(ACCOUNT, "site-a")).not.toBe(staticSiteBucketName(ACCOUNT, "site-b"));
  });

  /**
   * The one thing that moves the name, and only a teardown moves it.
   *
   * A bucket name is not reusable the moment it is deleted: recreating it
   * answers `OperationAborted` for minutes, which is how a teardown followed by
   * a redeploy failed on the name it had just released. Stability still holds
   * where it has to — within a generation, and for every project that has never
   * been torn down.
   */
  describe("infrastructure generation", () => {
    it("keeps the original name before any teardown", () => {
      expect(staticSiteBucketName(ACCOUNT, "web-inky", 1)).toBe(staticSiteBucketName(ACCOUNT, "web-inky"));
    });

    it("names a different bucket after a teardown released the previous one", () => {
      expect(staticSiteBucketName(ACCOUNT, "web-inky", 2)).toBe("dockier-251486138355-web-inky-static-g2");
      expect(staticSiteBucketName(ACCOUNT, "web-inky", 3)).not.toBe(staticSiteBucketName(ACCOUNT, "web-inky", 2));
    });

    it("stays stable within a generation, so retries and redeploys reuse one bucket", () => {
      expect(staticSiteBucketName(ACCOUNT, "web-inky", 4)).toBe(staticSiteBucketName(ACCOUNT, "web-inky", 4));
    });

    it("still fits in 63 characters with a long repo name", () => {
      const name = staticSiteBucketName(ACCOUNT, "a".repeat(200), 12);
      expect(name.length).toBe(63);
      expect(name.endsWith("-static-g12")).toBe(true);
      expect(name).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
    });
  });

  describe("S3 naming rules", () => {
    const cases: Array<[string, string]> = [
      ["My_Repo.Name", "underscores and dots"],
      ["UPPERCASE", "uppercase"],
      ["--leading-and-trailing--", "stray hyphens"],
      ["a__b..c", "consecutive separators"],
      ["x", "very short names"],
      ["", "an empty repo name"],
      ["a".repeat(120), "very long names"],
    ];

    for (const [repo, label] of cases) {
      it(`produces a valid bucket name for ${label}`, () => {
        const name = staticSiteBucketName(ACCOUNT, repo);
        expect(name.length).toBeGreaterThanOrEqual(3);
        expect(name.length).toBeLessThanOrEqual(63);
        // Lowercase alphanumerics and single hyphens, starting and ending alphanumeric.
        expect(name).toMatch(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
        expect(name).not.toMatch(/--/);
        expect(name.startsWith("dockier-")).toBe(true);
      });
    }

    it("stays within 63 characters even with a very long repo name", () => {
      // The previous scheme truncated the repo to 51 chars to leave room for
      // "-static-site". The prefix and account id changed that budget, so this
      // guards the recomputed value.
      const name = staticSiteBucketName(ACCOUNT, "a".repeat(200));
      expect(name.length).toBe(63);
      expect(name.endsWith("-static")).toBe(true);
    });
  });
});

describe("templateBucketName", () => {
  it("is one bucket per account, under the same namespace", () => {
    expect(templateBucketName(ACCOUNT)).toBe("dockier-251486138355-templates");
  });

  it("is within the S3 length limit", () => {
    expect(templateBucketName(ACCOUNT).length).toBeLessThanOrEqual(63);
  });

  it("no longer uses the legacy image-builder prefix", () => {
    // Was `image-builder-templates-<account>`, which fell outside a dockier-*
    // scoped IAM policy.
    expect(templateBucketName(ACCOUNT)).not.toContain("image-builder");
  });
});

describe("looksLikeSpa / notFoundBehaviourFor", () => {
  /**
   * How CloudFront answers a path with no object behind it.
   *
   * The original template mapped 403/404 to /index.html with a **200** for every
   * static site. For a multi-page build that makes every sub-page render the
   * homepage with a success status — indistinguishable from broken navigation,
   * and it hides real 404s. Observed live on a 41-page Astro site.
   *
   * The decision is made from the uploaded object keys, not the detected
   * framework: that same Astro repo was misdetected as framework "spa", so the
   * label cannot be trusted. The file layout can.
   */

  /** Trimmed from the real build that exposed the bug (Astro, build.format: "file"). */
  const ASTRO_MPA = [
    "index.html",
    "404.html",
    "editor.html",
    "es.html",
    "templates.html",
    "templates/abstract.html",
    "es/editor-de-correo-online.html",
    "robots.txt",
    "sitemap-index.xml",
    "_astro/preset-business.DK5tXpO4.avif",
  ];

  /** A Vite/React SPA: one HTML shell, hashed assets, no 404 page. */
  const VITE_SPA = [
    "index.html",
    "assets/index-BMiW7tC5.js",
    "assets/index-DdfsWXQS.css",
    "favicon.ico",
  ];

  it("treats a one-page build with hashed assets as an SPA", () => {
    expect(looksLikeSpa(VITE_SPA)).toBe(true);
  });

  it("serves the shell with a 200 for an SPA, so client-side routing works", () => {
    expect(notFoundBehaviourFor(VITE_SPA)).toEqual({ pagePath: "/index.html", responseCode: "200" });
  });

  it("does not treat a multi-page Astro build as an SPA", () => {
    expect(looksLikeSpa(ASTRO_MPA)).toBe(false);
  });

  it("returns a real 404 from the generator's own 404 page for a multi-page site", () => {
    expect(notFoundBehaviourFor(ASTRO_MPA)).toEqual({ pagePath: "/404.html", responseCode: "404" });
  });

  it("never returns a 200 for a multi-page site — this was the bug", () => {
    expect(notFoundBehaviourFor(ASTRO_MPA).responseCode).not.toBe("200");
  });

  it("treats a 404.html as multi-page even with a single other page", () => {
    // A dedicated 404 page is something only a multi-page generator emits, so it
    // outweighs the page count.
    expect(looksLikeSpa(["index.html", "404.html"])).toBe(false);
  });

  it("falls back to the homepage body but keeps a 404 status when no 404 page exists", () => {
    const keys = ["index.html", "about.html", "contact.html"];
    expect(notFoundBehaviourFor(keys)).toEqual({ pagePath: "/index.html", responseCode: "404" });
  });

  it("is case-insensitive about extensions and the 404 page", () => {
    expect(looksLikeSpa(["Index.HTML", "404.HTML"])).toBe(false);
    expect(looksLikeSpa(["Index.HTML"])).toBe(true);
  });

  it("treats an output with no HTML at all as an SPA shell rather than crashing", () => {
    // Degenerate, but ensureIndexHtml runs before this so it should not happen.
    expect(looksLikeSpa(["assets/app.js"])).toBe(true);
  });
});

describe("cacheControlFor", () => {
  /**
   * What a visitor is told to keep, and for how long.
   *
   * Every non-HTML object used to be uploaded as `max-age=31536000, immutable`
   * whatever its name was. For a build's hashed assets that is correct; for
   * `logo.png` or `style.css` it told browsers never to ask again, so replacing
   * one was invisible for a year — and unlike the CloudFront cache, a browser's
   * cannot be invalidated from our side. Hence: immutable only where the name
   * provably changes with the content.
   */
  const immutable = "public, max-age=31536000, immutable";
  const revalidate = "public, max-age=0, must-revalidate";

  it("always revalidates HTML — it is what names every hashed asset", () => {
    expect(cacheControlFor("index.html")).toBe("no-cache");
    expect(cacheControlFor("es/editor-de-correo-online.html")).toBe("no-cache");
    expect(cacheControlFor("Index.HTML")).toBe("no-cache");
  });

  it("caches a build's hashed output forever", () => {
    expect(cacheControlFor("assets/index-BMiW7tC5.js")).toBe(immutable);
    // A real Vite hash with no digit in it — only the directory says it is hashed.
    expect(cacheControlFor("assets/index-DdfsWXQS.css")).toBe(immutable);
    expect(cacheControlFor("_astro/preset-business.DK5tXpO4.avif")).toBe(immutable);
    expect(cacheControlFor("_next/static/chunks/main.1a2b3c4d.js")).toBe(immutable);
    // Hashed by name, at a path no framework convention covers.
    expect(cacheControlFor("js/bundle.9f8e7d6c5b4a.js")).toBe(immutable);
  });

  it("revalidates anything whose name survives the next deploy", () => {
    expect(cacheControlFor("favicon.ico")).toBe(revalidate);
    expect(cacheControlFor("robots.txt")).toBe(revalidate);
    expect(cacheControlFor("img/logo.png")).toBe(revalidate);
    expect(cacheControlFor("css/style.css")).toBe(revalidate);
    expect(cacheControlFor("sitemap-index.xml")).toBe(revalidate);
  });

  it("does not mistake a long word or a date for a content hash", () => {
    // The expensive mistake: a year of immutability for a name the user reuses.
    expect(cacheControlFor("img/hero-illustration.svg")).toBe(revalidate);
    expect(cacheControlFor("downloads/presentation-slides.pdf")).toBe(revalidate);
    expect(cacheControlFor("photo-2024.jpg")).toBe(revalidate);
    expect(cacheControlFor("screenshot-2024-11-03.png")).toBe(revalidate);
    expect(cacheControlFor("vendor/jquery-3.6.0.min.js")).toBe(revalidate);
  });
});
