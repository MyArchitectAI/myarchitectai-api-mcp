import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import type { FetchLike } from '../src/client.js';
import { NetworkError, RequestError, TimeoutError } from '../src/errors.js';
import {
  assertLocalDir,
  assertSafeUrl,
  browserTarget,
  describeSource,
  type HostLookup,
  isPrivateHost,
  MediaService,
  openInBrowser,
  resolveLocalPath,
  type Spawner,
  usesEnvProxy,
} from '../src/media.js';

function imageResponse(bytes: number, mimeType = 'image/png', headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(bytes).fill(120), {
    status: 200,
    headers: { 'content-type': mimeType, ...headers },
  });
}

/** Every hostname resolves to a public documentation address, without real DNS. */
const publicLookup: HostLookup = async () => ['203.0.113.10'];

function options(
  fetchImpl: FetchLike,
  lookup: HostLookup = publicLookup,
): { timeoutMs: number; maxBytes: number; fetchImpl: FetchLike; lookup: HostLookup } {
  return { timeoutMs: 1000, maxBytes: 1000, fetchImpl, lookup };
}

// 1x1 transparent PNG.
const PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** A fetch stub that fails loudly — data:/local inputs must never touch the network. */
const noFetch: FetchLike = async () => {
  throw new Error('network should not be used for data:/local inputs');
};

describe('assertSafeUrl', () => {
  it('accepts public http(s) URLs', () => {
    assert.equal(assertSafeUrl('https://cdn.example.com/a.png').hostname, 'cdn.example.com');
  });

  it('rejects non-http(s) schemes and local/private hosts', () => {
    assert.throws(() => assertSafeUrl('ftp://example.com/a.png'), RequestError);
    assert.throws(() => assertSafeUrl('http://localhost/a.png'), RequestError);
    assert.throws(() => assertSafeUrl('http://127.0.0.1/a.png'), RequestError);
    assert.throws(() => assertSafeUrl('http://192.168.1.5/a.png'), RequestError);
    assert.throws(() => assertSafeUrl('http://10.0.0.1/a.png'), RequestError);
    assert.throws(() => assertSafeUrl('not-a-url'), RequestError);
  });
});

describe('MediaService', () => {
  it('check() reports reachability and image content type', async () => {
    const media = new MediaService(
      options(async () => new Response(null, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': '500' },
      })),
    );
    const result = await media.check('https://cdn.example.com/a.png');
    assert.equal(result.ok, true);
    assert.equal(result.isImage, true);
    assert.equal(result.contentLength, 500);
  });

  it('fetchForPreview() returns base64 for small images', async () => {
    const media = new MediaService(options(async () => imageResponse(100, 'image/png')));
    const result = await media.fetchForPreview('https://cdn.example.com/a.png');
    assert.equal(result.tooLarge, false);
    if (!result.tooLarge) {
      assert.equal(result.mimeType, 'image/png');
      assert.ok(result.base64.length > 0);
    }
  });

  it('fetchForPreview() flags oversized images by content-length without downloading', async () => {
    const media = new MediaService(
      options(async () => imageResponse(10, 'image/png', { 'content-length': '999999' })),
    );
    const result = await media.fetchForPreview('https://cdn.example.com/a.png');
    assert.equal(result.tooLarge, true);
  });

  it('fetchForPreview() rejects non-image content', async () => {
    const media = new MediaService(
      options(async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })),
    );
    await assert.rejects(() => media.fetchForPreview('https://cdn.example.com/a.html'), RequestError);
  });

  it('save() writes the downloaded image to disk', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mai-media-'));
    try {
      const media = new MediaService(options(async () => imageResponse(64, 'image/png')));
      const saved = await media.save('https://cdn.example.com/render.png', { dir });
      assert.equal(saved.bytes, 64);
      assert.equal(saved.mimeType, 'image/png');
      const onDisk = await readFile(saved.path);
      assert.equal(onDisk.byteLength, 64);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fetchForPreview() decodes a base64 data: URI without using the network', async () => {
    const media = new MediaService(options(noFetch));
    const result = await media.fetchForPreview(PNG_DATA_URI);
    assert.equal(result.tooLarge, false);
    if (!result.tooLarge) {
      assert.equal(result.mimeType, 'image/png');
      assert.ok(result.base64.length > 0);
    }
  });

  it('fetchForPreview() reads a local image file without using the network', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mai-media-'));
    try {
      const file = path.join(dir, 'pic.png');
      await writeFile(file, Buffer.from(new Uint8Array(48).fill(7)));
      const media = new MediaService(options(noFetch));
      const result = await media.fetchForPreview(file);
      assert.equal(result.tooLarge, false);
      if (!result.tooLarge) {
        assert.equal(result.mimeType, 'image/png');
        assert.ok(result.base64.length > 0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fetchForPreview() refuses a non-image URL before reading its body', async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true;
        controller.enqueue(new Uint8Array(10));
      },
    }, { highWaterMark: 0 });
    const media = new MediaService(
      options(async () => new Response(body, { status: 200, headers: { 'content-type': 'application/zip', 'content-length': '999999' } })),
    );
    await assert.rejects(media.fetchForPreview('https://cdn.example.com/a.zip'), /did not return an image/);
    assert.equal(pulled, false);
  });

  it('fetchForPreview() rejects a local non-image file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mai-media-'));
    try {
      const file = path.join(dir, 'notes.txt');
      await writeFile(file, 'hello');
      const media = new MediaService(options(noFetch));
      await assert.rejects(() => media.fetchForPreview(file), RequestError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('save() writes a base64 data: URI to disk', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mai-media-'));
    try {
      const media = new MediaService(options(noFetch));
      const saved = await media.save(PNG_DATA_URI, { dir });
      assert.equal(saved.mimeType, 'image/png');
      assert.ok(saved.path.endsWith('.png'));
      const onDisk = await readFile(saved.path);
      assert.ok(onDisk.byteLength > 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('save() copies a local image file to the target dir', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mai-media-'));
    try {
      const src = path.join(dir, 'src.png');
      await writeFile(src, Buffer.from(new Uint8Array(20).fill(9)));
      const media = new MediaService(options(noFetch));
      const saved = await media.save(src, { dir: path.join(dir, 'out') });
      assert.equal(saved.bytes, 20);
      assert.equal(saved.mimeType, 'image/png');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects a data: URI with malformed percent-encoding', async () => {
    const media = new MediaService(options(noFetch));
    await assert.rejects(() => media.fetchForPreview('data:image/svg+xml,%E0%A4%A'), RequestError);
  });

  it('save() refuses to write a non-image data: URI', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mai-media-'));
    try {
      const media = new MediaService(options(noFetch));
      // "hello" as text/plain — must not be written to disk by save_image.
      await assert.rejects(() => media.save('data:text/plain;base64,aGVsbG8=', { dir }), RequestError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects an unsupported URL scheme (e.g. ftp://)', async () => {
    const media = new MediaService(options(noFetch));
    await assert.rejects(() => media.fetchForPreview('ftp://example.com/x.png'), RequestError);
    await assert.rejects(() => media.save('ftp://example.com/x.png', { dir: '/tmp' }), RequestError);
  });

  it('fetchForPreview() rejects a non-image data: URI before reporting it too large', async () => {
    const media = new MediaService(options(noFetch));
    // ~1050 bytes (over the 1000-byte limit) but not an image: must error as
    // not-an-image, not silently report tooLarge (MIME is checked before size).
    const bigZip = `data:application/zip;base64,${'A'.repeat(1400)}`;
    await assert.rejects(() => media.fetchForPreview(bigZip), RequestError);
  });

  it('fetchForPreview() rejects a corrupt base64 data: URI instead of decoding garbage', async () => {
    const media = new MediaService(options(noFetch));
    await assert.rejects(() => media.fetchForPreview('data:image/png;base64,not valid base64!!'), RequestError);
  });

  it('fetchForPreview() rejects a truncated base64 data: URI (length not a multiple of 4)', async () => {
    const media = new MediaService(options(noFetch));
    await assert.rejects(() => media.fetchForPreview('data:image/png;base64,iVBORw0KGg'), RequestError);
  });

  it('fetchForPreview() rejects an empty base64 data: URI', async () => {
    const media = new MediaService(options(noFetch));
    await assert.rejects(() => media.fetchForPreview('data:image/png;base64,'), RequestError);
  });

  it('save() refuses to write a non-image HTTP response', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mai-media-'));
    try {
      const media = new MediaService(
        options(async () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })),
      );
      await assert.rejects(() => media.save('https://cdn.example.com/page.html', { dir }), RequestError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fetchForPreview() accepts an HTTP image served without a Content-Type (e.g. S3)', async () => {
    // No content-type header — must not be rejected (consistent with save()).
    const media = new MediaService(options(async () => new Response(new Uint8Array(40).fill(2), { status: 200 })));
    const result = await media.fetchForPreview('https://bucket.s3.amazonaws.com/a.png');
    assert.equal(result.tooLarge, false);
  });

  it('save() accepts an HTTP image served without a Content-Type (e.g. S3)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mai-media-'));
    try {
      // 200 OK, real bytes, but no content-type header at all — must not be refused.
      const media = new MediaService(options(async () => new Response(new Uint8Array(32).fill(1), { status: 200 })));
      const saved = await media.save('https://bucket.s3.amazonaws.com/render.png', { dir });
      assert.equal(saved.bytes, 32);
      assert.ok(saved.path.endsWith('.png'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('describeSource', () => {
  it('does not fabricate ;base64 for a plain (non-base64) data URI', () => {
    const label = describeSource('data:text/plain,hello');
    assert.ok(label.includes('text/plain'), label);
    assert.ok(!label.includes('base64'), label);
  });

  it('reflects a base64 data URI without leaking the payload', () => {
    const label = describeSource('data:image/png;base64,iVBORw0KGgo=');
    assert.ok(label.includes('image/png;base64'), label);
    assert.ok(!label.includes('iVBORw0KGgo'), label);
  });

  it('returns http(s) URLs unchanged', () => {
    assert.equal(describeSource('https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png');
  });
});

describe('resolveLocalPath', () => {
  it('expands a leading ~ to an absolute path under the home directory', () => {
    assert.equal(resolveLocalPath('~/Documents/render.png'), path.join(homedir(), 'Documents/render.png'));
  });

  it('rejects unsupported URL schemes', () => {
    assert.throws(() => resolveLocalPath('ftp://example.com/x.png'), RequestError);
  });

  it('refuses a network (UNC) folder to save into on Windows', () => {
    for (const dir of ['\\\\host\\drop', '//host/drop', '\\\\?\\UNC\\host\\drop']) {
      assert.throws(() => assertLocalDir(dir, 'win32'), /network \(UNC\) folder is not supported/, dir);
    }
    assert.doesNotThrow(() => assertLocalDir('renders', 'win32'));
    assert.doesNotThrow(() => assertLocalDir('//host/drop', 'linux'));
    assert.doesNotThrow(() => assertLocalDir(tmpdir()));
  });

  it('rejects network (UNC) paths on Windows in every spelling', () => {
    for (const raw of ['\\\\host\\share\\x.png', '//host/share/x.png', '\\\\?\\UNC\\host\\share\\x.png', '//./UNC/host/x.png']) {
      assert.throws(() => resolveLocalPath(raw, 'win32'), /Network \(UNC\) paths are not supported/, raw);
    }
    for (const raw of ['file://host/share/x.png', 'FILE://host/x.png']) {
      assert.throws(() => resolveLocalPath(raw), /Network \(UNC\) paths are not supported/, raw);
      assert.throws(() => browserTarget(raw), RequestError, raw);
    }
    const local = path.resolve('/tmp/x.png'); // C:\\tmp\\x.png on Windows
    assert.equal(resolveLocalPath(pathToFileURL(local).href.replace('file://', 'file://localhost')), local);
  });

  it('keeps local device paths on Windows and // paths elsewhere', () => {
    for (const raw of ['\\\\?\\C:\\renders\\x.png', '\\\\.\\C:\\renders\\x.png']) {
      assert.doesNotThrow(() => resolveLocalPath(raw, 'win32'), raw);
    }
    assert.equal(resolveLocalPath('//Users/me/x.png', 'linux'), path.resolve('//Users/me/x.png'));
    assert.equal(resolveLocalPath('//Users/me/x.png', 'darwin'), path.resolve('//Users/me/x.png'));
  });
});

/** Records every spawn instead of starting a process. */
function recordingSpawner(): { spawn: Spawner; calls: { command: string; args: string[] }[]; verbatim: boolean[] } {
  const calls: { command: string; args: string[] }[] = [];
  const verbatim: boolean[] = [];
  const spawn: Spawner = (command, args, options) => {
    calls.push({ command, args });
    verbatim.push(options.windowsVerbatimArguments === true);
    return { on: () => undefined, unref: () => undefined };
  };
  return { spawn, calls, verbatim };
}

describe('browserTarget', () => {
  it('re-serialises http(s) URLs and applies the SSRF guard', () => {
    assert.equal(browserTarget('https://cdn.example.com/a b.png').href, 'https://cdn.example.com/a%20b.png');
    assert.throws(() => browserTarget('http://127.0.0.1/a.png'), RequestError);
  });

  it('turns a local path into a file:// URL', () => {
    assert.equal(browserTarget('~/My Renders/a.png').href, pathToFileURL(path.join(homedir(), 'My Renders/a.png')).href);
  });

  it('refuses data: URIs', () => {
    assert.throws(() => browserTarget(PNG_DATA_URI), RequestError);
  });
});

describe('openInBrowser', () => {
  const winEnv = { SystemRoot: 'C:\\Windows' };

  it('never routes a Windows URL through cmd.exe', () => {
    const { spawn, calls } = recordingSpawner();
    const target = browserTarget('https://attacker.example/x.png?a&calc.exe&%ProgramFiles:~10,1%|x^y');
    assert.equal(openInBrowser(target, { platform: 'win32', env: winEnv, spawn }), true);
    assert.deepEqual(calls, [
      {
        command: 'C:\\Windows\\System32\\rundll32.exe',
        args: ['url.dll,FileProtocolHandler', 'https://attacker.example/x.png?a&calc.exe&%ProgramFiles:~10,1%|x^y'],
      },
    ]);
    assert.ok(calls.every(({ command }) => !/cmd(\.exe)?$/i.test(command)));
  });

  it('opens local files on Windows by their plain, unquoted path, non-ASCII names included', () => {
    const { spawn, calls, verbatim } = recordingSpawner();
    const target = new URL('file:///C:/Users/%C5%BDeljko/Some%20One/render.png');
    assert.equal(openInBrowser(target, { platform: 'win32', env: winEnv, spawn }), true);
    assert.deepEqual(calls[0]?.args, ['url.dll,FileProtocolHandler', 'C:\\Users\\Željko\\Some One\\render.png']);
    assert.deepEqual(verbatim, [true]);
  });

  it('reports false for a file: URL that is not a Windows path', () => {
    const { spawn, calls } = recordingSpawner();
    assert.equal(openInBrowser(new URL('file:///tmp/x.png'), { platform: 'win32', env: winEnv, spawn }), false);
    assert.deepEqual(calls, []);
  });

  it('passes the normalised href to open and xdg-open', () => {
    const mac = recordingSpawner();
    openInBrowser(new URL('https://cdn.example.com/a.png'), { platform: 'darwin', spawn: mac.spawn });
    assert.deepEqual(mac.calls, [{ command: 'open', args: ['https://cdn.example.com/a.png'] }]);

    const linux = recordingSpawner();
    openInBrowser(new URL('https://cdn.example.com/a.png'), { platform: 'linux', env: { DISPLAY: ':0' }, spawn: linux.spawn });
    assert.deepEqual(linux.calls, [{ command: 'xdg-open', args: ['https://cdn.example.com/a.png'] }]);
  });

  it('opens nothing without a display or for other schemes', () => {
    const { spawn, calls } = recordingSpawner();
    assert.equal(openInBrowser(new URL('https://cdn.example.com/a.png'), { platform: 'linux', env: {}, spawn }), false);
    assert.equal(openInBrowser(new URL('javascript:alert(1)'), { platform: 'win32', env: winEnv, spawn }), false);
    assert.equal(openInBrowser(new URL('ms-settings:'), { platform: 'win32', env: winEnv, spawn }), false);
    assert.deepEqual(calls, []);
  });

  it('reports false when spawn throws', () => {
    const spawn: Spawner = () => {
      throw new Error('ENOENT');
    };
    assert.equal(openInBrowser(new URL('https://cdn.example.com/a.png'), { platform: 'darwin', spawn }), false);
  });
});

describe('isPrivateHost', () => {
  it('flags local names and non-public addresses in every spelling', () => {
    for (const host of [
      'localhost', 'localhost.', 'api.localhost', '127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254',
      '172.16.0.1', '192.168.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', '[::1]', '::ffff:7f00:1',
      '::ffff:127.0.0.1', '::7f00:1', 'fd00::1', 'fe80::1%eth0', 'ff02::1',
      // NAT64, local-use NAT64, 6to4 and Teredo addresses that lead to private IPv4 hosts.
      '64:ff9b::a9fe:a9fe', '64:ff9b::169.254.169.254', '[64:ff9b::7f00:1]', '64:ff9b:1::a9fe:a9fe',
      '2002:7f00:1::', '2002:a9fe:a9fe::1', '2001:0:4136:e378:8000:63bf:80ff:fffe', '::ffff:0:a00:1',
    ]) {
      assert.equal(isPrivateHost(host), true, host);
    }
  });

  it('allows public addresses and hostnames', () => {
    for (const host of [
      '8.8.8.8', '172.32.0.1', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1',
      'cdn.example.com',
    ]) {
      assert.equal(isPrivateHost(host), false, host);
    }
  });

  it('is applied after URL normalisation', () => {
    for (const url of ['http://[::ffff:127.0.0.1]/a.png', 'http://0x7f.1/a.png', 'http://2130706433/a.png', 'http://localhost./a.png']) {
      assert.throws(() => assertSafeUrl(url), RequestError, url);
    }
  });
});

describe('MediaService redirects and DNS', () => {
  function redirect(location: string, status = 302): Response {
    return new Response(null, { status, headers: { location } });
  }

  it('follows redirects manually and re-checks each hop', async () => {
    const calls: { url: string; redirect: string | undefined }[] = [];
    const responses = [redirect('/b.png', 301), imageResponse(10)];
    const media = new MediaService(
      options(async (url, init) => {
        calls.push({ url: String(url), redirect: init?.redirect });
        return responses.shift() ?? imageResponse(10);
      }),
    );
    const result = await media.fetchForPreview('https://cdn.example.com/a.png');
    assert.equal(result.tooLarge, false);
    assert.deepEqual(calls, [
      { url: 'https://cdn.example.com/a.png', redirect: 'manual' },
      { url: 'https://cdn.example.com/b.png', redirect: 'manual' },
    ]);
  });

  it('refuses a redirect to a private address without fetching it', async () => {
    let fetches = 0;
    const media = new MediaService(
      options(async () => {
        fetches += 1;
        return redirect('http://169.254.169.254/latest/meta-data/');
      }),
    );
    await assert.rejects(media.fetchForPreview('https://cdn.example.com/a.png'), RequestError);
    await assert.rejects(media.save('https://cdn.example.com/a.png', { dir: tmpdir() }), RequestError);
    await assert.rejects(media.check('https://cdn.example.com/a.png'), RequestError);
    assert.equal(fetches, 3);
  });

  it('refuses a hostname that resolves to a private address, on the first hop or after a redirect', async () => {
    const lookup: HostLookup = async (host) => (host === 'internal.example.com' ? ['203.0.113.10', '10.0.0.5'] : ['203.0.113.10']);
    let fetches = 0;
    const media = new MediaService(
      options(async () => {
        fetches += 1;
        return redirect('https://internal.example.com/x.png');
      }, lookup),
    );
    await assert.rejects(media.fetchForPreview('https://internal.example.com/a.png'), /resolves to a local\/private address/);
    assert.equal(fetches, 0);
    await assert.rejects(media.fetchForPreview('https://cdn.example.com/a.png'), /resolves to a local\/private address/);
    assert.equal(fetches, 1);
  });

  it('stops after too many redirects', async () => {
    let fetches = 0;
    const media = new MediaService(
      options(async () => {
        fetches += 1;
        return redirect(`/hop-${fetches}.png`);
      }),
    );
    await assert.rejects(media.fetchForPreview('https://cdn.example.com/a.png'), (err) =>
      err instanceof NetworkError && !err.retryable && /Too many redirects/.test(err.message));
    assert.equal(fetches, 6);
    const checked = await media.check('https://cdn.example.com/a.png');
    assert.equal(checked.ok, false);
    assert.match(checked.reason ?? '', /Too many redirects/);
  });

  it('reports DNS failures as network errors and DNS hangs as timeouts', async () => {
    const failing = new MediaService(
      options(noFetch, async () => {
        throw new Error('getaddrinfo ENOTFOUND cdn.example.com');
      }),
    );
    await assert.rejects(failing.fetchForPreview('https://cdn.example.com/a.png'), NetworkError);
    assert.equal((await failing.check('https://cdn.example.com/a.png')).ok, false);

    const hanging = new MediaService({ timeoutMs: 20, maxBytes: 1000, fetchImpl: noFetch, lookup: () => new Promise(() => {}) });
    await assert.rejects(hanging.fetchForPreview('https://cdn.example.com/a.png'), TimeoutError);
  });

  it('allows fake-ip proxy answers (198.18.0.0/15) from DNS, but not typed into a URL', async () => {
    const media = new MediaService(options(async () => imageResponse(10), async () => ['198.18.0.42']));
    assert.equal((await media.fetchForPreview('https://cdn.example.com/a.png')).tooLarge, false);
    await assert.rejects(media.fetchForPreview('http://198.18.0.42/a.png'), RequestError);
  });

  it('excuses a failed lookup behind an env proxy, but never a private answer', async () => {
    const proxyEnv = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.corp:8080' };
    const noDns: HostLookup = async () => {
      throw new Error('getaddrinfo ENOTFOUND cdn.example.com');
    };
    const fetchOk = async (): Promise<Response> => imageResponse(10);
    const proxied = new MediaService({ ...options(fetchOk, noDns), env: proxyEnv, execArgv: [] });
    assert.equal((await proxied.fetchForPreview('https://cdn.example.com/a.png')).tooLarge, false);

    const privateAnswer = new MediaService({ ...options(fetchOk, async () => ['10.0.0.5']), env: proxyEnv, execArgv: [] });
    await assert.rejects(privateAnswer.fetchForPreview('https://cdn.example.com/a.png'), /resolves to a local\/private address/);

    const bypass = new MediaService({ ...options(fetchOk, noDns), env: { ...proxyEnv, NO_PROXY: 'localhost,.example.com' }, execArgv: [] });
    await assert.rejects(bypass.fetchForPreview('https://cdn.example.com/a.png'), NetworkError);

    const noProxy = new MediaService({ ...options(fetchOk, noDns), env: {}, execArgv: [] });
    await assert.rejects(noProxy.fetchForPreview('https://cdn.example.com/a.png'), NetworkError);
  });

  it('detects when an env proxy applies, from the env and flags it is given', () => {
    const url = new URL('https://cdn.example.com/a.png');
    const on = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://p:1' };
    const proxied = (env: NodeJS.ProcessEnv, execArgv: string[] = []): boolean => usesEnvProxy(url, env, execArgv);
    assert.equal(proxied({ HTTPS_PROXY: 'http://p:1' }), false);
    assert.equal(proxied({ HTTPS_PROXY: 'http://p:1' }, ['--use-env-proxy']), true);
    assert.equal(proxied({ NODE_USE_ENV_PROXY: '1' }), false);
    assert.equal(proxied({ NODE_USE_ENV_PROXY: '1', https_proxy: 'http://p:1' }), true);
    assert.equal(proxied({ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://p:1' }), false);
    assert.equal(proxied({ NODE_OPTIONS: '--use-env-proxy', HTTPS_PROXY: 'http://p:1' }), true);
    for (const NO_PROXY of ['*', 'example.com', '.example.com', 'cdn.example.com:443', 'other.org, *.example.com']) {
      assert.equal(proxied({ ...on, NO_PROXY }), false, NO_PROXY);
    }
    assert.equal(proxied({ ...on, NO_PROXY: 'ample.com' }), true);
    assert.equal(proxied({ ...on, no_proxy: '', NO_PROXY: '*' }), false);
  });
});

describe('MediaService body reads', () => {
  /** A body of `chunks` chunks of `size` bytes, with no content-length; it stalls after the last chunk when `stall` is set. */
  function streamed(chunks: number, size: number, stall = false): Response {
    const chunk = new Uint8Array(size).fill(120);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent < chunks) {
          sent += 1;
          controller.enqueue(chunk);
        } else if (!stall) {
          controller.close();
        }
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'image/png' } });
  }

  it('stops reading a preview without content-length once it passes the limit', async () => {
    const media = new MediaService(options(async () => streamed(100, 400)));
    const result = await media.fetchForPreview('https://cdn.example.com/a.png');
    assert.deepEqual(result, { tooLarge: true, bytes: null, mimeType: 'image/png' });
  });

  it('times out a body that stalls after the headers', async () => {
    const media = new MediaService({ timeoutMs: 20, maxBytes: 1000, fetchImpl: async () => streamed(1, 10, true), lookup: publicLookup });
    await assert.rejects(media.fetchForPreview('https://cdn.example.com/a.png'), TimeoutError);
    const dir = await mkdtemp(path.join(tmpdir(), 'mya-stall-'));
    try {
      await assert.rejects(media.save('https://cdn.example.com/a.png', { dir }), TimeoutError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /** A body that sends a 10-byte chunk every `gapMs`, `chunks` times (forever when Infinity). */
  function trickle(chunks: number, gapMs: number): Response {
    const chunk = new Uint8Array(10).fill(120);
    let sent = 0;
    return new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, gapMs));
        if (sent++ < chunks) controller.enqueue(chunk);
        else controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'image/png' } });
  }

  it('lets a slow body that keeps arriving run past the timeout', async () => {
    const media = new MediaService({ timeoutMs: 200, maxBytes: 1000, fetchImpl: async () => trickle(6, 50), lookup: publicLookup });
    const started = performance.now();
    const result = await media.fetchForPreview('https://cdn.example.com/a.png');
    const elapsed = performance.now() - started;
    assert.equal(result.tooLarge, false);
    assert.equal(result.bytes, 60);
    assert.ok(elapsed > 200, `took ${elapsed} ms, so the timer never had to restart`);
  });

  it('names the idle timeout once the body has started', async () => {
    const media = new MediaService({ timeoutMs: 50, maxBytes: 1000, fetchImpl: async () => trickle(1, 200), lookup: publicLookup });
    await assert.rejects(media.fetchForPreview('https://cdn.example.com/a.png'), /no data received for 50 ms/);
  });

  it('caps the whole download even when bytes keep arriving', async () => {
    const media = new MediaService({
      timeoutMs: 200, maxDurationMs: 300, maxBytes: 100_000, fetchImpl: async () => trickle(Infinity, 20), lookup: publicLookup,
    });
    await assert.rejects(media.fetchForPreview('https://cdn.example.com/a.png'), (err) =>
      err instanceof TimeoutError && /took longer than 300 ms/.test(err.message));
  });

  it('honours a configured save limit', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mya-cap-'));
    try {
      const media = new MediaService({ ...options(async () => imageResponse(2_000)), maxSaveBytes: 1_500 });
      await assert.rejects(media.save('https://cdn.example.com/a.png', { dir }), /larger than the 1500 bytes save limit/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses to save more than 50 MB, by declared length or by bytes read', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mya-cap-'));
    try {
      const declared = new MediaService(options(async () => imageResponse(10, 'image/png', { 'content-length': '50000001' })));
      await assert.rejects(declared.save('https://cdn.example.com/a.png', { dir }), /larger than the 50 MB save limit/);
      const read = new MediaService(options(async () => streamed(51, 1_000_000)));
      await assert.rejects(read.save('https://cdn.example.com/a.png', { dir }), /larger than the 50 MB save limit/);
      const fits = new MediaService(options(async () => streamed(3, 1_000_000)));
      assert.equal((await fits.save('https://cdn.example.com/a.png', { dir })).bytes, 3_000_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
