/**
 * GitHub download service
 *
 * Downloads the latest release from the GitHub repository
 * and caches it for 1 hour
 */

import { createWriteStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { siteConfig } from "@/config/site-config";
import { env } from "@/env";
import { logger } from "@/lib/logger";

// Use a writable cache directory on serverless (e.g. Vercel) and a local dir in dev
const DEFAULT_CACHE_DIR = join(process.cwd(), ".cache", "downloads");
const RUNTIME_CACHE_DIR = join(tmpdir(), "shipkit", "downloads");
const CACHE_DIR = process.env.VERCEL ? RUNTIME_CACHE_DIR : DEFAULT_CACHE_DIR;
const CACHE_DURATION = 1000 * 60 * 60; // 1 hour

interface DownloadMetadata {
  url: string;
  timestamp: number;
  version: string;
}

/**
 * GitHub answers a rejected credential with 401 instead of falling back to
 * anonymous access, so attaching a dead token makes a repository unreachable
 * that would have answered fine with no header at all:
 *
 *     curl -H 'Authorization: Bearer ghp_<revoked>' .../repos/<public>  -> 401
 *     curl                                          .../repos/<public>  -> 200
 *
 * Only 401 qualifies for the anonymous retry. GitHub also uses 403 for rate
 * limiting, and the anonymous limit (60/hr) is far below the authenticated one
 * (5000/hr), so dropping the credential on a 403 makes that case worse. LAC-5206.
 */
const CREDENTIAL_REJECTED_STATUS = 401;

/**
 * Request headers for the GitHub API, with the credential attached unless this
 * is the anonymous retry of a request GitHub already rejected.
 */
function buildRequestHeaders(anonymous: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": "Shipkit-Downloader",
    Accept: "application/vnd.github.v3+json",
  };
  if (!anonymous && env?.GITHUB_ACCESS_TOKEN) {
    headers.Authorization = `Bearer ${env.GITHUB_ACCESS_TOKEN}`;
  }
  return headers;
}

/**
 * Log that the configured credential was rejected.
 *
 * Names the environment variable only, never the credential: `logger` has no
 * level filter and copies its metadata into OpenTelemetry span attributes.
 */
function logCredentialRejected(url: string) {
  logger.warn("GITHUB_ACCESS_TOKEN was rejected by GitHub; retrying anonymously", {
    url,
    reason: "credential_rejected",
  });
}

/**
 * Make an authenticated GitHub API request with redirect following
 */
async function makeGitHubRequest(
  url: string,
  { anonymous = false }: { anonymous?: boolean } = {}
): Promise<{
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  data: any;
}> {
  return new Promise((resolve, reject) => {
    const makeRequest = (requestUrl: string) => {
      const headers = buildRequestHeaders(anonymous);

      https
        .get(requestUrl, { headers }, (response) => {
          if (
            response.statusCode === 301 ||
            response.statusCode === 302 ||
            response.statusCode === 307
          ) {
            const redirectUrl = response.headers.location;
            if (!redirectUrl) {
              reject(new Error("Redirect location not found"));
              return;
            }
            makeRequest(redirectUrl);
            return;
          }

          let data = "";
          response.on("data", (chunk) => {
            data += chunk;
          });

          response.on("end", () => {
            try {
              resolve({
                statusCode: response.statusCode ?? 500,
                headers: response.headers,
                data: data ? JSON.parse(data) : null,
              });
            } catch (_e) {
              reject(new Error("Failed to parse response"));
            }
          });
        })
        .on("error", reject);
    };

    makeRequest(url);
  });
}

/**
 * Make a GitHub API request, retrying once without the credential if GitHub
 * rejects it, so a dead token cannot take down a repository that needs no
 * credential at all.
 *
 * `credentialRejected` reports that the first attempt was rejected, which stays
 * the cause worth naming even when the anonymous retry fails too.
 */
async function requestGitHubWithAnonymousFallback(
  url: string
): Promise<Awaited<ReturnType<typeof makeGitHubRequest>> & { credentialRejected: boolean }> {
  const authenticated = await makeGitHubRequest(url);

  if (authenticated.statusCode !== CREDENTIAL_REJECTED_STATUS || !env?.GITHUB_ACCESS_TOKEN) {
    return { ...authenticated, credentialRejected: false };
  }

  logCredentialRejected(url);
  const anonymous = await makeGitHubRequest(url, { anonymous: true });
  return { ...anonymous, credentialRejected: true };
}

/**
 * Verify GitHub token has required permissions for private repository access
 */
async function verifyTokenPermissions(): Promise<{
  isValid: boolean;
  scopes?: string[];
  error?: string;
}> {
  try {
    const apiUrl = `https://api.github.com/repos/${siteConfig.deliveryRepo.owner}/${siteConfig.deliveryRepo.name}`;
    const { statusCode, headers, data, credentialRejected } =
      await requestGitHubWithAnonymousFallback(apiUrl);

    // Check OAuth scopes
    const scopes = headers["x-oauth-scopes"]?.toString().split(", ");
    if (env?.GITHUB_ACCESS_TOKEN) {
      logger.info("GitHub token scopes", { scopes });
    }

    // Public repos will return 200 without a token
    if (statusCode === 200) {
      return { isValid: true, scopes };
    }

    logger.error("GitHub repository accessibility check failed", {
      statusCode,
      headers,
      data,
      credentialRejected,
    });

    const message = data?.message ?? "Unknown error";

    // A private repository answers 404 to an anonymous caller. Reporting that
    // status on its own would read as "repository missing" and hide the dead
    // credential that is the actual cause, so name both.
    return {
      isValid: false,
      scopes,
      error: credentialRejected
        ? `GITHUB_ACCESS_TOKEN was rejected (401 Bad credentials) and the repository is not readable anonymously (${statusCode} ${message}). Rotate the token.`
        : message,
    };
  } catch (error) {
    logger.error("GitHub repository accessibility request failed", { error });
    return {
      isValid: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

/**
 * Ensures the cache directory exists
 */
async function ensureCacheDir() {
  try {
    await stat(CACHE_DIR);
  } catch {
    await mkdir(CACHE_DIR, { recursive: true });
  }
}

/**
 * Gets the cached file path for a given version
 */
function getCacheFilePath(version: string) {
  return join(CACHE_DIR, `shipkit-${version}.zip`);
}

/**
 * Gets the metadata file path
 */
function getMetadataPath() {
  return join(CACHE_DIR, "metadata.json");
}

/**
 * Reads the metadata file
 */
async function readMetadata(): Promise<DownloadMetadata | null> {
  try {
    const metadataPath = getMetadataPath();
    const content = await readFile(metadataPath, "utf-8");
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Writes metadata to the cache
 */
async function writeMetadata(metadata: DownloadMetadata) {
  const metadataPath = getMetadataPath();
  await writeFile(metadataPath, JSON.stringify(metadata, null, 2));
}

/**
 * Downloads a file from a URL to a local path
 */
async function downloadFile(url: string, filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const makeRequest = (requestUrl: string, anonymous = false) => {
      const headers = buildRequestHeaders(anonymous);

      https
        .get(requestUrl, { headers }, (response) => {
          if (
            response.statusCode === 301 ||
            response.statusCode === 302 ||
            response.statusCode === 307
          ) {
            const redirectUrl = response.headers.location;
            if (!redirectUrl) {
              reject(new Error("Redirect location not found"));
              return;
            }
            // Carry the flag across the redirect, or a rejected credential
            // would be re-attached after every hop and retried forever.
            makeRequest(redirectUrl, anonymous);
            return;
          }

          // A dead token should not cost us an archive that needs no
          // credential, so try once more without it. LAC-5206.
          if (
            response.statusCode === CREDENTIAL_REJECTED_STATUS &&
            !anonymous &&
            env?.GITHUB_ACCESS_TOKEN
          ) {
            response.resume(); // Drain the abandoned body so the socket is freed.
            logCredentialRejected(requestUrl);
            makeRequest(requestUrl, true);
            return;
          }

          if (response.statusCode !== 200) {
            let data = "";
            response.on("data", (chunk) => {
              data += chunk;
            });
            response.on("end", () => {
              try {
                const errorDetails = JSON.parse(data);
                logger.error("GitHub API error details", {
                  errorDetails,
                  statusCode: response.statusCode,
                  headers: response.headers,
                  url: requestUrl,
                });
              } catch (e) {
                logger.error("Failed to parse GitHub API error response", {
                  data,
                  error: e,
                });
              }
              reject(
                new Error(
                  `Failed to download: ${response.statusCode} - ${response.statusMessage}${
                    anonymous
                      ? " (retried anonymously after GITHUB_ACCESS_TOKEN was rejected; rotate the token)"
                      : ""
                  }`
                )
              );
            });
            return;
          }

          const fileStream = createWriteStream(filePath);
          pipeline(response, fileStream)
            .then(() => resolve())
            .catch(reject);
        })
        .on("error", (error) => {
          logger.error("Download request failed", { error, url: requestUrl });
          reject(error);
        });
    };

    makeRequest(url);
  });
}

/**
 * Repackage a GitHub zipball so the root directory uses a clean name
 * instead of the default "owner-repo-sha" format.
 *
 * Uses JSZip for portability (no shell dependency on unzip/zip).
 */
async function repackageZip(filePath: string): Promise<void> {
  const targetName = siteConfig.title.toLowerCase();

  try {
    const JSZip = (await import("jszip")).default;
    const zipData = await readFile(filePath);
    const zip = await JSZip.loadAsync(zipData);

    // GitHub zipballs have a single root dir like "owner-repo-sha/"
    const allPaths = Object.keys(zip.files);
    const rootPrefix = allPaths[0]?.split("/")[0];

    if (!rootPrefix || rootPrefix === targetName) {
      return; // Already clean or can't determine root
    }

    // Rebuild zip with renamed root directory
    const newZip = new JSZip();
    for (const [path, file] of Object.entries(zip.files)) {
      const newPath = path.replace(rootPrefix, targetName);
      if (file.dir) {
        newZip.folder(newPath);
      } else {
        const content = await file.async("nodebuffer");
        newZip.file(newPath, content);
      }
    }

    const output = await newZip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });

    await writeFile(filePath, output);
    logger.info("Repackaged zip with clean root directory", { from: rootPrefix, to: targetName });
  } catch (err) {
    logger.warn("Failed to repackage zip, using original", { error: err });
  }
}

/**
 * Downloads the latest release
 */
async function downloadLatestRelease(): Promise<{
  filePath: string;
  version: string;
}> {
  await ensureCacheDir();

  // First, verify token permissions
  const { isValid, scopes, error } = await verifyTokenPermissions();
  if (!isValid) {
    throw new Error(
      `GitHub token verification failed: ${error}. Required scopes: repo. Current scopes: ${
        scopes?.join(", ") ?? "none"
      }`
    );
  }

  try {
    // Use the main branch as version since we're not using releases
    const version = "main";
    const filePath = getCacheFilePath(version);

    // Check if we already have this version cached
    try {
      await stat(filePath);
      logger.info("Using cached archive", { version });
      return { filePath, version };
    } catch {
      // File doesn't exist, continue with download
    }

    // Download using GitHub API
    logger.info("Downloading repository archive", { version });
    const downloadUrl = `https://api.github.com/repos/${siteConfig.deliveryRepo.owner}/${siteConfig.deliveryRepo.name}/zipball/main`;

    logger.info("Starting download", { url: downloadUrl });
    await downloadFile(downloadUrl, filePath);

    // Repackage to use a clean directory name instead of GitHub's
    // "<owner>-<name>-<sha>" zipball root, here "lacymorrow-shipkit-<sha>".
    await repackageZip(filePath);

    // Update metadata
    await writeMetadata({
      url: downloadUrl,
      timestamp: Date.now(),
      version,
    });

    return { filePath, version };
  } catch (error) {
    logger.error("Error downloading archive", { error });
    throw error;
  }
}

/**
 * Gets the path to the latest ZIP file
 * Downloads it if necessary or if cache is expired
 */
export async function getLatestReleaseFile(): Promise<string> {
  const metadata = await readMetadata();
  const cacheExpired = !metadata || Date.now() - metadata.timestamp > CACHE_DURATION;

  if (cacheExpired) {
    logger.info("Cache expired, downloading new archive");
    const { filePath } = await downloadLatestRelease();
    return filePath;
  }

  const filePath = getCacheFilePath(metadata.version);
  try {
    await stat(filePath);
    logger.info("Using cached archive", { version: metadata.version });
    return filePath;
  } catch {
    // File missing, download again
    logger.info("Cache file missing, downloading new archive");
    const { filePath: newPath } = await downloadLatestRelease();
    return newPath;
  }
}
