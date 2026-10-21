import type { Buffer } from "node:buffer";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { MetadataRoute } from "next";
import { getActiveAuthors, getAuthorByName } from "@/config/blog-authors";
import { routes } from "@/config/routes";
import { siteConfig } from "@/config/site-config";
import { type BlogPost, getBlogCategories, getBlogPosts } from "@/lib/blog";
import { changelogManifest } from "@/lib/generated/changelog-manifest";

interface ContentFile {
  slug: string;
  path: string;
}

// Mirrors generateStaticParams in blog/authors/[author]/page.tsx so every
// rendered author page is also listed in the sitemap.
function getBlogAuthorIds(posts: BlogPost[]): string[] {
  const authorIds = new Set<string>();
  getActiveAuthors().forEach((author) => {
    authorIds.add(author.id);
  });
  posts.forEach((post) => {
    if (post.author) {
      authorIds.add(getAuthorByName(post.author).id);
    }
    if (post.authorObject) {
      authorIds.add(post.authorObject.id);
    }
    post.authorObjects?.forEach((author) => {
      authorIds.add(author.id);
    });
  });
  return Array.from(authorIds);
}

// Utility function to get content files
async function getContentFiles(contentDir: string): Promise<ContentFile[]> {
  try {
    let fullPath: string;

    // Docs are in root docs/ directory, other content is in src/content/
    if (contentDir === "docs") {
      fullPath = join(process.cwd(), "docs");
    } else {
      fullPath = join(process.cwd(), "src/content", contentDir);
    }

    const files = await readdir(fullPath, { recursive: true });
    return files
      .filter(
        (file: string | Buffer): file is string =>
          typeof file === "string" && (file.endsWith(".mdx") || file.endsWith(".md"))
      )
      .map((file: string) => ({
        slug: file.replace(/\.(mdx|md)$/, ""),
        path: join(fullPath, file),
      }));
  } catch (error) {
    console.error(`Error reading ${contentDir} directory:`, error);
    return [];
  }
}

// The shard ids this route serves. Exported so robots.ts can advertise the
// real sitemap URLs: with generateSitemaps, Next serves /sitemap/<id>.xml and
// there is no /sitemap.xml to link to (LAC-3513).
export function getSitemapShardIds(): number[] {
  const ids = [0]; // Static routes

  // Only include blog sitemap if blog is enabled
  if (process.env.NEXT_PUBLIC_HAS_BLOG === "true") {
    ids.push(1); // Blog posts
    ids.push(2); // Documentation
  } else {
    ids.push(1); // Documentation (when blog is disabled)
  }

  if (changelogManifest.length > 0) {
    ids.push(ids.length); // Changelog entries
  }

  return ids;
}

// This function will be called at build time and can also be called on-demand.
// Synchronous: the shard list is derived from env + the changelog manifest, so
// there is nothing to await (it previously awaited two discarded fs reads).
export function generateSitemaps() {
  return getSitemapShardIds().map((id) => ({ id }));
}

// Next 16 hands `id` to this route as a Promise that resolves to the URL
// segment, i.e. a string. It was typed as `number` and switched on directly, so
// every `case` missed, every shard fell through to `default` and the whole
// sitemap shipped empty (LAC-3513).
export default async function sitemap({
  id,
}: {
  id: Promise<string> | string | number;
}): Promise<MetadataRoute.Sitemap> {
  const shard = Number(await id);
  // Marketing pages (highest priority)
  const marketingRoutes = [
    {
      url: siteConfig.url,
      lastModified: new Date(),
      changeFrequency: "daily" as const,
      priority: 1,
    },
    {
      url: `${siteConfig.url}${routes.features}`,
      lastModified: new Date(),
      changeFrequency: "weekly" as const,
      priority: 0.9,
    },
    {
      url: `${siteConfig.url}${routes.pricing}`,
      lastModified: new Date(),
      changeFrequency: "weekly" as const,
      priority: 0.9,
    },
  ];

  // Documentation pages (high priority)
  const docRoutes = [
    {
      url: `${siteConfig.url}${routes.docs}`,
      lastModified: new Date(),
      changeFrequency: "daily" as const,
      priority: 0.8,
    },
  ];

  // Changelog index
  const changelogRoute = {
    url: `${siteConfig.url}/changelog`,
    lastModified: new Date(),
    changeFrequency: "weekly" as const,
    priority: 0.6,
  };

  // Support pages (lower priority)
  const supportRoutes = [
    {
      url: `${siteConfig.url}${routes.faq}`,
      lastModified: new Date(),
      changeFrequency: "weekly" as const,
      priority: 0.6,
    },
    {
      url: `${siteConfig.url}${routes.terms}`,
      lastModified: new Date(),
      changeFrequency: "monthly" as const,
      priority: 0.4,
    },
    {
      url: `${siteConfig.url}${routes.privacy}`,
      lastModified: new Date(),
      changeFrequency: "monthly" as const,
      priority: 0.4,
    },
  ];

  // When we have dynamic routes, we can split them into multiple sitemaps
  // based on the id parameter
  switch (shard) {
    case 0:
      // Main sitemap with static routes
      return [...marketingRoutes, ...docRoutes, changelogRoute, ...supportRoutes];
    case 1: {
      // Blog posts sitemap (only when blog is enabled)
      if (process.env.NEXT_PUBLIC_HAS_BLOG !== "true") {
        // When blog is disabled, case 1 is documentation
        const docFiles = await getContentFiles("docs");
        const docsRoutes = await Promise.all(
          docFiles.map(async (file) => {
            const stats = await stat(file.path);
            return {
              url: `${siteConfig.url}${routes.docs}/${file.slug}`,
              lastModified: stats.mtime,
              changeFrequency: "weekly" as const,
              priority: 0.7,
            };
          })
        );
        return docsRoutes;
      }
      const blogFiles = await getContentFiles("blog");
      const blogRoutes = await Promise.all(
        blogFiles.map(async (file) => {
          const stats = await stat(file.path);
          return {
            url: `${siteConfig.url}${routes.blog}/${file.slug}`,
            lastModified: stats.mtime,
            changeFrequency: "monthly" as const,
            priority: 0.6,
          };
        })
      );

      // The blog index, category and author pages are indexable and rendered by
      // generateStaticParams, so they belong in the sitemap too (LAC-3513).
      const posts = await getBlogPosts().catch(() => []);
      const blogIndexRoute = {
        url: `${siteConfig.url}${routes.blog}`,
        lastModified: new Date(),
        changeFrequency: "weekly" as const,
        priority: 0.7,
      };
      const categoryRoutes = getBlogCategories(posts).map((category) => ({
        url: `${siteConfig.url}${routes.blog}/categories/${encodeURIComponent(category.name)}`,
        lastModified: new Date(),
        changeFrequency: "weekly" as const,
        priority: 0.5,
      }));
      const authorRoutes = getBlogAuthorIds(posts).map((authorId) => ({
        url: `${siteConfig.url}${routes.blog}/authors/${encodeURIComponent(authorId)}`,
        lastModified: new Date(),
        changeFrequency: "weekly" as const,
        priority: 0.4,
      }));

      return [blogIndexRoute, ...blogRoutes, ...categoryRoutes, ...authorRoutes];
    }
    case 2: {
      // Documentation pages sitemap (only when blog is enabled)
      if (process.env.NEXT_PUBLIC_HAS_BLOG !== "true") {
        // When blog is disabled, case 2 should not be called
        return [];
      }
      const docFiles = await getContentFiles("docs");
      const docsRoutes = await Promise.all(
        docFiles.map(async (file) => {
          const stats = await stat(file.path);
          return {
            url: `${siteConfig.url}${routes.docs}/${file.slug}`,
            lastModified: stats.mtime,
            changeFrequency: "weekly" as const,
            priority: 0.7,
          };
        })
      );
      return docsRoutes;
    }
    default: {
      // Changelog sitemap (last segment, dynamic ID based on blog config)
      if (changelogManifest.length > 0) {
        const changelogId = process.env.NEXT_PUBLIC_HAS_BLOG === "true" ? 3 : 2;
        if (shard === changelogId) {
          return changelogManifest.map((entry) => ({
            url: `${siteConfig.url}/changelog/${(entry.frontmatter.slug as string | undefined) ?? entry.filename.replace(/\.(mdx?|md)$/, "")}`,
            lastModified: entry.frontmatter.publishedAt
              ? new Date(entry.frontmatter.publishedAt as string)
              : new Date(),
            changeFrequency: "monthly" as const,
            priority: 0.5,
          }));
        }
      }
      return [];
    }
  }
}
