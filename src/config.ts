/**
 * Server identity and runtime configuration, loaded and validated from the
 * environment.
 */

import { readFileSync } from 'node:fs';
import { ConfigError } from './errors.js';

export const SERVER_NAME = 'myarchitectai-mcp';

// Fits a base64-encoded 50 MB preview plus its JSON envelope, while bounding stdin.
export const MAX_STDIO_MESSAGE_BYTES = 64 * 1024 * 1024;
// Tools accept small, flat argument objects; bound validation of unexpected input.
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

/**
 * Server version, read from package.json at runtime so it can't drift from the
 * published package. package.json is always present in the npm tarball and sits
 * one directory above the compiled `dist/` (and above `src/` in development).
 */
export const SERVER_VERSION: string = ((): string => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

export const DEFAULT_BASE_URL = 'https://api.myarchitectai.com/v1';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_DOWNLOAD_DIR = 'renders';
const DEFAULT_MAX_PREVIEW_BYTES = 5_000_000;
const DEFAULT_MAX_SAVE_BYTES = 50_000_000;

const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_RETRIES = 10;
const MIN_PREVIEW_BYTES = 1_024;
const MAX_PREVIEW_BYTES = 50_000_000;
const MAX_SAVE_BYTES = 500_000_000;

export interface Config {
  /** API key sent as the `x-api-key` header. */
  apiKey: string;
  /** API base URL, without a trailing slash. */
  baseUrl: string;
  /** Total request budget in milliseconds, including retries and response body. */
  timeoutMs: number;
  /** Maximum safe retries inside the total request budget (0 disables retries). */
  maxRetries: number;
  /** Directory for `save_image` downloads (relative paths resolve from cwd). */
  downloadDir: string;
  /** Max bytes to embed inline in `preview_image` before falling back to a URL. */
  maxPreviewBytes: number;
  /** Max bytes `save_image` downloads from a URL. */
  maxSaveBytes: number;
  /** Optional path to persist session generation history across restarts. */
  stateFile: string | undefined;
}

/**
 * Build a {@link Config} from environment variables.
 *
 * @throws {ConfigError} if the API key is missing or an override is invalid.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env.MYARCHITECTAI_API_KEY?.trim();
  if (!apiKey) {
    throw new ConfigError(
      'MYARCHITECTAI_API_KEY is not set. Provide your MyArchitectAI API key via the ' +
        'MYARCHITECTAI_API_KEY environment variable. Get a key at https://portal.myarchitectai.com.',
    );
  }

  return {
    apiKey,
    baseUrl: normalizeBaseUrl(env.MYARCHITECTAI_BASE_URL),
    timeoutMs: parseBoundedInt(env.MYARCHITECTAI_TIMEOUT_MS, {
      name: 'MYARCHITECTAI_TIMEOUT_MS',
      fallback: DEFAULT_TIMEOUT_MS,
      min: MIN_TIMEOUT_MS,
      max: MAX_TIMEOUT_MS,
    }),
    maxRetries: parseBoundedInt(env.MYARCHITECTAI_MAX_RETRIES, {
      name: 'MYARCHITECTAI_MAX_RETRIES',
      fallback: DEFAULT_MAX_RETRIES,
      min: 0,
      max: MAX_RETRIES,
    }),
    downloadDir: env.MYARCHITECTAI_DOWNLOAD_DIR?.trim() || DEFAULT_DOWNLOAD_DIR,
    maxPreviewBytes: parseBoundedInt(env.MYARCHITECTAI_MAX_PREVIEW_BYTES, {
      name: 'MYARCHITECTAI_MAX_PREVIEW_BYTES',
      fallback: DEFAULT_MAX_PREVIEW_BYTES,
      min: MIN_PREVIEW_BYTES,
      max: MAX_PREVIEW_BYTES,
    }),
    maxSaveBytes: parseBoundedInt(env.MYARCHITECTAI_MAX_SAVE_BYTES, {
      name: 'MYARCHITECTAI_MAX_SAVE_BYTES',
      fallback: DEFAULT_MAX_SAVE_BYTES,
      min: MIN_PREVIEW_BYTES,
      max: MAX_SAVE_BYTES,
    }),
    stateFile: env.MYARCHITECTAI_STATE_FILE?.trim() || undefined,
  };
}

function normalizeBaseUrl(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) return DEFAULT_BASE_URL;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`MYARCHITECTAI_BASE_URL is not a valid URL: "${value}"`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ConfigError(`MYARCHITECTAI_BASE_URL must use http or https: "${value}"`);
  }
  return value.replace(/\/+$/, '');
}

function parseBoundedInt(
  raw: string | undefined,
  opts: { name: string; fallback: number; min: number; max: number },
): number {
  const value = raw?.trim();
  if (!value) return opts.fallback;

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < opts.min || parsed > opts.max) {
    throw new ConfigError(
      `${opts.name} must be an integer between ${opts.min} and ${opts.max}. Received: "${value}".`,
    );
  }
  return parsed;
}

/**
 * A non-secret fingerprint of the API key for diagnostics — a leading ellipsis
 * plus the last 4 characters. Enough to confirm *which* key is active (e.g.
 * after a rotation, or when a paste mismatch causes 403s) without ever exposing
 * the full secret.
 */
export function apiKeyFingerprint(apiKey: string): string {
  return `…${apiKey.slice(-4)}`;
}
