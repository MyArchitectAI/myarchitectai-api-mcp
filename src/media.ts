/**
 * Generic image utilities for the QoL tools: fetching arbitrary image URLs
 * (for inline preview), downloading them to disk, HEAD-checking them, and
 * opening them in a browser when a display is available.
 *
 * These never send the MyArchitectAI API key — the URLs they touch are public
 * (generation outputs) or user-supplied inputs. A light SSRF guard blocks
 * loopback/private addresses (which the remote API couldn't fetch anyway).
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { BlockList, isIP } from 'node:net';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { FetchLike } from './client.js';
import { MyArchitectAIError, NetworkError, RequestError, TimeoutError, UpstreamError } from './errors.js';

export interface UrlCheck {
  ok: boolean;
  status: number;
  contentType: string | null;
  contentLength: number | null;
  isImage: boolean;
  reason?: string | undefined;
}

export type PreviewFetch =
  | { tooLarge: false; mimeType: string; bytes: number; base64: string }
  /** `bytes` is null when the download passed the limit before its size was known. */
  | { tooLarge: true; bytes: number | null; mimeType: string | null };

export interface SavedImage {
  path: string;
  bytes: number;
  mimeType: string;
}

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
};

/** Resolves a hostname to every address it currently points at. */
export type HostLookup = (hostname: string) => Promise<string[]>;

const systemLookup: HostLookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

const MAX_REDIRECTS = 5;
const DEFAULT_MAX_SAVE_BYTES = 50_000_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class MediaService {
  readonly #fetch: FetchLike;
  readonly #lookup: HostLookup;
  readonly #env: NodeJS.ProcessEnv;
  readonly #execArgv: readonly string[];
  readonly #maxSaveBytes: number;
  readonly #timeoutMs: number;
  readonly #maxDurationMs: number;
  readonly #maxBytes: number;

  constructor(opts: {
    timeoutMs: number;
    maxBytes: number;
    /** Overall limit for one request, body included. Defaults to 10 × timeoutMs, and at least 10 minutes. */
    maxDurationMs?: number;
    fetchImpl?: FetchLike;
    lookup?: HostLookup;
    env?: NodeJS.ProcessEnv;
    execArgv?: readonly string[];
    /** Largest image `save()` downloads. Defaults to 50 MB. */
    maxSaveBytes?: number;
  }) {
    this.#fetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#lookup = opts.lookup ?? systemLookup;
    this.#env = opts.env ?? process.env;
    this.#execArgv = opts.execArgv ?? process.execArgv;
    this.#maxSaveBytes = opts.maxSaveBytes ?? DEFAULT_MAX_SAVE_BYTES;
    this.#timeoutMs = opts.timeoutMs;
    this.#maxDurationMs = opts.maxDurationMs ?? Math.max(10 * opts.timeoutMs, 600_000);
    this.#maxBytes = opts.maxBytes;
  }

  /** HEAD-check a URL for reachability and image content-type. */
  async check(rawUrl: string): Promise<UrlCheck> {
    let response: Response;
    try {
      response = await this.#request(rawUrl, 'HEAD', async (r) => r);
    } catch (err) {
      if (err instanceof MyArchitectAIError && (err.kind === 'network' || err.kind === 'timeout')) {
        return { ok: false, status: 0, contentType: null, contentLength: null, isImage: false, reason: err.message };
      }
      throw err;
    }
    const contentType = response.headers.get('content-type');
    const length = response.headers.get('content-length');
    return {
      ok: response.ok,
      status: response.status,
      contentType,
      contentLength: length !== null && Number.isFinite(Number(length)) ? Number(length) : null,
      isImage: isImageMime(contentType),
    };
  }

  /**
   * Load an image for inline preview from an HTTPS URL, a `data:` URI, or a
   * local file path, falling back to "too large" if it exceeds the embed limit.
   */
  async fetchForPreview(rawInput: string): Promise<PreviewFetch> {
    if (classifyImageInput(rawInput) !== 'http') {
      const { bytes, mimeType } = await loadLocalOrDataImage(rawInput);
      // We already hold the bytes, so reject non-images before deciding "too
      // large": a 5 MB zip should error as not-an-image, not report tooLarge.
      if (!isImageMime(mimeType)) {
        throw new RequestError(
          `Input is not an image (content-type: ${mimeType}): ${describeSource(rawInput)}`,
        );
      }
      if (bytes.byteLength > this.#maxBytes) {
        return { tooLarge: true, bytes: bytes.byteLength, mimeType };
      }
      return { tooLarge: false, mimeType, bytes: bytes.byteLength, base64: bytes.toString('base64') };
    }

    return this.#request(rawInput, 'GET', async (response, read): Promise<PreviewFetch> => {
      if (!response.ok) {
        throw new UpstreamError(`Image fetch failed: HTTP ${response.status} for ${rawInput}`, {
          status: response.status,
          retryable: false,
        });
      }
      // Reject only an explicit non-image type, before reading the body — consistent with
      // save(), which tolerates a missing Content-Type (common on S3/object storage).
      const contentType = response.headers.get('content-type');
      if (contentType !== null && !isImageMime(contentType)) {
        await response.body?.cancel();
        throw new RequestError(`URL did not return an image (content-type: ${contentType}): ${rawInput}`);
      }
      const body = await readCapped(response, this.#maxBytes, read);
      if ('tooLarge' in body) {
        return { tooLarge: true, bytes: body.tooLarge, mimeType: contentType };
      }
      const { bytes } = body;
      return {
        tooLarge: false,
        mimeType: contentType ?? 'application/octet-stream',
        bytes: bytes.byteLength,
        base64: Buffer.from(bytes).toString('base64'),
      };
    });
  }

  /**
   * Save an image to disk under `dir` from an HTTPS URL, a `data:` URI, or a
   * local file path, returning the saved path.
   */
  async save(rawInput: string, opts: { dir: string; filename?: string }): Promise<SavedImage> {
    const kind = classifyImageInput(rawInput);

    let mimeType: string;
    let buffer: Buffer;
    let nameHint: string;
    if (kind === 'http') {
      ({ mimeType, buffer } = await this.#request(rawInput, 'GET', async (response, read) => {
        if (!response.ok) {
          throw new UpstreamError(`Image download failed: HTTP ${response.status} for ${rawInput}`, {
            status: response.status,
            retryable: false,
          });
        }
        // Reject only an explicit non-image type — many image hosts (e.g. S3)
        // omit Content-Type entirely, and we shouldn't refuse those.
        const ct = response.headers.get('content-type');
        if (ct !== null && !isImageMime(ct)) {
          throw new RequestError(`URL did not return an image (content-type: ${ct}): ${rawInput}`);
        }
        const body = await readCapped(response, this.#maxSaveBytes, read);
        if ('tooLarge' in body) {
          const limit = this.#maxSaveBytes % 1_000_000 === 0 ? `${this.#maxSaveBytes / 1_000_000} MB` : `${this.#maxSaveBytes} bytes`;
          throw new RequestError(`Image is larger than the ${limit} save limit (MYARCHITECTAI_MAX_SAVE_BYTES): ${rawInput}`);
        }
        return { mimeType: ct ?? 'application/octet-stream', buffer: Buffer.from(body.bytes) };
      }));
      nameHint = filenameFromUrl(rawInput);
    } else {
      const loaded = await loadLocalOrDataImage(rawInput);
      if (!isImageMime(loaded.mimeType)) {
        throw new RequestError(
          `Input is not an image (content-type: ${loaded.mimeType}): ${describeSource(rawInput)}`,
        );
      }
      mimeType = loaded.mimeType;
      buffer = loaded.bytes;
      nameHint = kind === 'path' ? path.basename(resolveLocalPath(rawInput)) : 'image';
    }

    const dirAbs = path.resolve(opts.dir);
    await mkdir(dirAbs, { recursive: true });
    const name = ensureExtension(sanitizeFilename(opts.filename ?? nameHint), mimeType);
    const dest = await uniquePath(path.join(dirAbs, name));
    await writeFile(dest, buffer);
    return { path: dest, bytes: buffer.byteLength, mimeType };
  }

  /**
   * Fetches with every redirect hop run through the SSRF guard, and the addresses a hostname resolves to
   * checked as far as a lookup ahead of the fetch can: see #assertPublicAddresses for what that misses.
   * The timeout covers getting the headers. Once they arrive it restarts, and while `handle` reads the body
   * it is an idle timeout, restarted by `progress()` on every chunk. `#maxDurationMs` caps the whole request,
   * so a server that trickles bytes can't hold it open indefinitely either.
   */
  async #request<T>(
    rawUrl: string,
    method: 'GET' | 'HEAD',
    handle: (response: Response, read: BodyRead) => Promise<T>,
  ): Promise<T> {
    let url = assertSafeUrl(rawUrl);
    const controller = new AbortController();
    const state: { expired: 'headers' | 'idle' | 'total' | null } = { expired: null };
    const expire = (why: 'headers' | 'idle' | 'total') => (): void => {
      state.expired = why;
      controller.abort();
    };
    let timer = setTimeout(expire('headers'), this.#timeoutMs);
    const deadline = setTimeout(expire('total'), this.#maxDurationMs);
    const progress = (): void => {
      clearTimeout(timer);
      timer = setTimeout(expire('idle'), this.#timeoutMs);
    };
    try {
      for (let redirects = 0; ; redirects++) {
        await abortable(this.#assertPublicAddresses(url), controller.signal);
        const response = await this.#fetch(url.toString(), {
          method,
          redirect: 'manual',
          headers: { accept: 'image/*,*/*' },
          signal: controller.signal,
        });
        const location = response.headers.get('location');
        if (!REDIRECT_STATUSES.has(response.status) || location === null) {
          progress();
          return await handle(response, { signal: controller.signal, progress });
        }
        await response.body?.cancel();
        if (redirects === MAX_REDIRECTS) {
          throw new NetworkError(`Too many redirects (over ${MAX_REDIRECTS}) fetching ${rawUrl}`, undefined, { retryable: false });
        }
        url = assertSafeUrl(URL.canParse(location, url.href) ? new URL(location, url).href : location);
      }
    } catch (err) {
      if (err instanceof MyArchitectAIError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new TimeoutError(
          state.expired === 'idle'
            ? `Request to ${rawUrl} stopped: no data received for ${this.#timeoutMs} ms.`
            : state.expired === 'total'
              ? `Request to ${rawUrl} timed out: the download took longer than ${this.#maxDurationMs} ms.`
              : `Request to ${rawUrl} timed out after ${this.#timeoutMs} ms.`,
        );
      }
      throw new NetworkError(`Network error fetching ${rawUrl}: ${err instanceof Error ? err.message : String(err)}`, err);
    } finally {
      clearTimeout(timer);
      clearTimeout(deadline);
    }
  }

  // The fetch resolves the name again, so a DNS rebind between the two lookups is not covered.
  async #assertPublicAddresses(url: URL): Promise<void> {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) !== 0) return;
    let addresses: string[];
    try {
      addresses = await this.#lookup(host);
    } catch (err) {
      // Behind an env proxy the proxy resolves the name, so a machine without outside DNS can still
      // fetch. Only a failed lookup is excused: a private answer is refused, proxy or not.
      if (usesEnvProxy(url, this.#env, this.#execArgv)) return;
      throw err;
    }
    for (const address of addresses) {
      if (isPrivateHost(address) && !FAKE_IP.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')) {
        throw new RequestError(`Refusing to fetch ${host}: it resolves to a local/private address (${address})`);
      }
    }
  }
}

/** True when Node's fetch sends this URL through an env-configured HTTP(S) proxy (NODE_USE_ENV_PROXY). */
export function usesEnvProxy(
  url: URL,
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
): boolean {
  const flags = [...execArgv, ...(env.NODE_OPTIONS ?? '').split(/\s+/)];
  if (env.NODE_USE_ENV_PROXY !== '1' && !flags.includes('--use-env-proxy')) return false;
  const proxy = url.protocol === 'https:' ? env.https_proxy || env.HTTPS_PROXY : env.http_proxy || env.HTTP_PROXY;
  if (!proxy) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const bypassed = (env.no_proxy || env.NO_PROXY || '').split(/[\s,]+/).some((entry) => {
    const name = entry.toLowerCase().replace(/^\*?\./, '').replace(/:\d+$/, '');
    return entry === '*' || (name !== '' && (host === name || host.endsWith(`.${name}`)));
  });
  return !bypassed;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

interface BodyRead {
  signal: AbortSignal;
  progress: () => void;
}

/** The whole body, or `tooLarge` once it passes `limit`: the declared length, or null if none was given. */
async function readCapped(
  response: Response,
  limit: number,
  { signal, progress }: BodyRead,
): Promise<{ bytes: Uint8Array } | { tooLarge: number | null }> {
  if (response.body === null) return { bytes: new Uint8Array(0) };
  const declared = Number(response.headers.get('content-length'));
  if (declared > limit) {
    await response.body.cancel();
    return { tooLarge: declared };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) return { bytes: Buffer.concat(chunks, total) };
      progress();
      total += value.byteLength;
      if (total > limit) return { tooLarge: null };
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** True on macOS/Windows, or on Linux when an X11/Wayland display is present. */
export function detectDisplay(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform === 'darwin' || platform === 'win32') return true;
  return Boolean(env.DISPLAY ?? env.WAYLAND_DISPLAY);
}

export type Spawner = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => { on(event: 'error', listener: (err: Error) => void): unknown; unref(): void };

export interface OpenerOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: Spawner;
}

const OPENABLE_PROTOCOLS = new Set(['http:', 'https:', 'file:']);

/**
 * The URL to hand the OS opener for a preview input: a re-validated http(s)
 * URL, or a `file://` URL for a local path. Throws for `data:` URIs.
 */
export function browserTarget(raw: string): URL {
  switch (classifyImageInput(raw)) {
    case 'http':
      return assertSafeUrl(raw);
    case 'path':
      return pathToFileURL(resolveLocalPath(raw));
    case 'data':
      throw new RequestError('A data: URI cannot be opened in a browser.');
  }
}

/** Best-effort: open a URL in the default browser. Returns false if no display or on error. */
export function openInBrowser(target: URL, options: OpenerOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (!detectDisplay(platform, env)) return false;
  const href = target.href;
  if (!OPENABLE_PROTOCOLS.has(target.protocol)) return false;
  try {
    const [command, args]: [string, string[]] =
      platform === 'darwin'
        ? ['open', [href]]
        : platform === 'win32'
          // Never cmd.exe: it would parse & | ^ % in the URL as shell syntax.
          // A plain path, not a percent-encoded file: URL, so non-ASCII folder names survive.
          ? [path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), [
            'url.dll,FileProtocolHandler',
            target.protocol === 'file:' ? fileURLToPath(target, { windows: true }) : href,
          ]]
          : ['xdg-open', [href]];
    // rundll32 hands FileProtocolHandler the rest of its command line as one string, so Node must not
    // add quotes around a path with spaces. Neither a Windows path nor an encoded URL can contain a quote.
    const child = (options.spawn ?? spawn)(command, args, {
      detached: true,
      stdio: 'ignore',
      ...(platform === 'win32' ? { windowsVerbatimArguments: true } : {}),
    });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Validate a URL is http(s) and not a loopback/private address. */
export function assertSafeUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new RequestError(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new RequestError(`Only http(s) URLs are allowed: ${raw}`);
  }
  if (isPrivateHost(url.hostname)) {
    throw new RequestError(`Refusing to fetch a local/private address: ${url.hostname}`);
  }
  return url;
}

// IPv4 rules also match the same address written as IPv4-mapped IPv6 (::ffff:a.b.c.d).
const NON_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, 'ipv4');
}
// ::ffff:0:0:0/96 is IPv4-translated (RFC 2765), 64:ff9b:1::/48 local-use NAT64 and 2001::/32 Teredo:
// none is a public image host.
for (const [network, prefix] of [
  ['::', 96], ['::ffff:0:0:0', 96], ['64:ff9b:1::', 48], ['2001::', 32], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, 'ipv6');
}

// Fake-ip proxies (Clash, Surge, sing-box) answer every DNS query with an address in 198.18.0.0/15 and
// route it to the real host, so the range is allowed in DNS answers but not typed into a URL.
const FAKE_IP = new BlockList();
FAKE_IP.addSubnet('198.18.0.0', 15, 'ipv4');

/** True for localhost names and loopback, private, link-local, CGNAT, multicast or reserved IPs. */
export function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const family = isIP(h);
  if (family === 0) return false;
  if (family === 4) return NON_PUBLIC.check(h, 'ipv4');
  const v4 = embeddedIPv4(h);
  return NON_PUBLIC.check(h, 'ipv6') || (v4 !== null && NON_PUBLIC.check(v4, 'ipv4'));
}

/** The IPv4 address inside a NAT64 (64:ff9b::/96) or 6to4 (2002::/16) address, which can reach it. */
function embeddedIPv4(ipv6: string): string | null {
  const g = expandIPv6(ipv6);
  const at = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0) ? 6 : g[0] === 0x2002 ? 1 : -1;
  if (at === -1) return null;
  const [hi = 0, lo = 0] = g.slice(at, at + 2);
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
}

function expandIPv6(ipv6: string): number[] {
  // The URL parser rewrites a dotted IPv4 tail as hex, leaving only hex groups and at most one "::".
  const hex = new URL(`http://[${ipv6}]`).hostname.slice(1, -1);
  const gap = hex.indexOf('::');
  const groups = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const left = groups(gap === -1 ? hex : hex.slice(0, gap));
  const right = gap === -1 ? [] : groups(hex.slice(gap + 2));
  const zeros = gap === -1 ? [] : Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...zeros, ...right].map((x) => parseInt(x, 16));
}

function isImageMime(contentType: string | null): boolean {
  return contentType !== null && contentType.toLowerCase().startsWith('image/');
}

type ImageInputKind = 'http' | 'data' | 'path';

/** Classify a preview/save input as an HTTP(S) URL, a `data:` URI, or a local path. */
export function classifyImageInput(raw: string): ImageInputKind {
  if (/^https?:\/\//i.test(raw)) return 'http';
  if (/^data:/i.test(raw)) return 'data';
  return 'path'; // absolute, relative, ~, or file://
}

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  svg: 'image/svg+xml',
};

function mimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  return EXT_MIME[ext] ?? 'application/octet-stream';
}

/** Resolve a local input (absolute, relative, `~`, or `file://`) to an absolute path. */
export function resolveLocalPath(raw: string, platform: NodeJS.Platform = process.platform): string {
  if (/^file:\/\//i.test(raw)) {
    const host = URL.canParse(raw) ? new URL(raw).hostname : '';
    // The URL parser already turns file://localhost/ into an empty host.
    if (host !== '') throw networkPathError(raw);
    let resolved: string;
    try {
      resolved = fileURLToPath(raw);
    } catch {
      throw new RequestError(`Invalid file:// URL: ${raw}`);
    }
    if (isNetworkPath(resolved, platform)) throw networkPathError(raw);
    return resolved;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    throw new RequestError(
      `Unsupported URL scheme: ${raw}. Expected an https:// URL, a data: URI, or a local file path.`,
    );
  }
  const expanded = raw === '~' || raw.startsWith('~/') ? path.join(homedir(), raw.slice(1)) : raw;
  const resolved = path.resolve(expanded);
  if (isNetworkPath(raw, platform) || isNetworkPath(resolved, platform)) throw networkPathError(raw);
  return resolved;
}

// On Windows, reading \\host\share\x.png or opening file://host/share/x.png connects over SMB
// and can send the user's Windows (NTLM) credentials to that host.
// Only on Windows: elsewhere //x is an ordinary local path. \\?\C:\… and \\.\… are local device paths
// there, but \\?\UNC\… is a share again.
function isNetworkPath(p: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32' || !/^[\\/]{2}/.test(p)) return false;
  return !/^[\\/]{2}[?.][\\/]/.test(p) || /^[\\/]{2}[?.][\\/]unc[\\/]/i.test(p);
}

/** Refuses a save folder on a network share. For folders the agent names, not the user's own configuration. */
export function assertLocalDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  if (isNetworkPath(dir, platform) || isNetworkPath(path.resolve(dir), platform)) {
    throw new RequestError(`Saving to a network (UNC) folder is not supported: ${dir}. Choose a local folder.`);
  }
}

function networkPathError(raw: string): RequestError {
  return new RequestError(`Network (UNC) paths are not supported: ${raw}. Copy the image to a local folder first.`);
}

/** Decode a `data:[<mime>][;base64],<payload>` URI into bytes + mime type. */
function decodeDataUri(raw: string): { bytes: Buffer; mimeType: string } {
  const comma = raw.indexOf(',');
  if (comma === -1) throw new RequestError('Invalid data: URI (missing comma).');
  const meta = raw.slice('data:'.length, comma);
  const payload = raw.slice(comma + 1);
  const segments = meta.split(';');
  const mimeType = segments[0]?.trim() || 'application/octet-stream';
  const isBase64 = segments.slice(1).some((s) => s.trim().toLowerCase() === 'base64');
  let bytes: Buffer;
  if (isBase64) {
    bytes = decodeBase64Strict(payload);
  } else {
    try {
      bytes = Buffer.from(decodeURIComponent(payload), 'utf8');
    } catch {
      throw new RequestError('Invalid data: URI (malformed percent-encoding).');
    }
  }
  return { bytes, mimeType };
}

/**
 * Decode a base64 data-URI payload, rejecting malformed input. Data-URI base64
 * (RFC 2045) is canonical: the charset plus padding to a multiple of four — we
 * require exactly that, then an exact round-trip. `Buffer.from` otherwise
 * silently drops invalid characters and truncated groups, decoding a corrupt or
 * truncated payload to the wrong bytes with no error surfaced.
 */
function decodeBase64Strict(payload: string): Buffer {
  const normalized = payload.replace(/\s/g, '');
  if (normalized === '' || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized) || normalized.length % 4 !== 0) {
    throw new RequestError('Invalid data: URI (empty or malformed base64 payload).');
  }
  const bytes = Buffer.from(normalized, 'base64');
  if (bytes.toString('base64') !== normalized) {
    throw new RequestError('Invalid data: URI (truncated or malformed base64 payload).');
  }
  return bytes;
}

async function readLocalImage(raw: string): Promise<{ bytes: Buffer; mimeType: string }> {
  const abs = resolveLocalPath(raw);
  try {
    const bytes = await readFile(abs);
    return { bytes, mimeType: mimeFromPath(abs) };
  } catch (err) {
    throw new RequestError(`Cannot read local file ${abs}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Load bytes + mime for a non-HTTP input (a `data:` URI or a local file path). */
async function loadLocalOrDataImage(raw: string): Promise<{ bytes: Buffer; mimeType: string }> {
  return classifyImageInput(raw) === 'data' ? decodeDataUri(raw) : readLocalImage(raw);
}

/** A short, log-safe label for an image input (a `data:` URI can be megabytes long). */
export function describeSource(input: string): string {
  if (/^data:/i.test(input)) {
    // Show the real metadata (mime + any encoding token), not a fabricated
    // ";base64" — the payload may be plain text (e.g. `data:text/plain,hello`).
    const comma = input.indexOf(',');
    const meta = (comma === -1 ? input.slice('data:'.length) : input.slice('data:'.length, comma)).slice(0, 64);
    return `data:${meta},… (inline data URI)`;
  }
  return input;
}

function extensionFromMime(contentType: string): string | undefined {
  const base = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  return MIME_EXT[base];
}

function filenameFromUrl(rawUrl: string): string {
  try {
    const last = new URL(rawUrl).pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : 'image';
  } catch {
    return 'image';
  }
}

function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[/\\]/g, '_')
    .replace(/[^\w.-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 200);
  return cleaned || 'image';
}

function ensureExtension(name: string, mimeType: string): string {
  if (path.extname(name)) return name;
  const ext = extensionFromMime(mimeType);
  return ext ? `${name}.${ext}` : name;
}

async function uniquePath(target: string): Promise<string> {
  if (!(await pathExists(target))) return target;
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(dir, `${base}-${i}${ext}`);
    if (!(await pathExists(candidate))) return candidate;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}
