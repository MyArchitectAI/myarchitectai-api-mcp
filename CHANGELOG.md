# @myarchitectai/mcp

## 1.4.0

### Minor Changes

- 88d064d: Hardened image handling. On Windows, `preview_image` with `open: true` no longer goes through `cmd.exe` (closing a command-injection hole). Image fetches now re-check each redirect, refuse hostnames that resolve to private addresses (behind an env proxy, a failed local DNS lookup is allowed, but a private answer is still refused), and stream with an idle timeout. On Windows, network (UNC) paths are refused for reading, opening and `save_image` folders. `save_image` downloads are capped at 50 MB by default, configurable with the new `MYARCHITECTAI_MAX_SAVE_BYTES` environment variable (1024–500000000).

## 1.3.1

### Patch Changes

- afc182c: Add `mcpName` and a `server.json` so the server can be listed in the official MCP Registry as `com.myarchitectai/mcp`.

## 1.3.0

### Minor Changes

- 84c0df6: Add an optional `outputFormat` input to the `set_atmosphere` and `change_textures` tools: `webp` (default), `jpg` or `png`.

## 1.2.0

### Minor Changes

- 5cb2ac4: Add an optional `speed` input to the `animate` tool: `standard` (default) for the highest quality, or `fast` for a 768p video in a fraction of the time, at the same cost.

### Patch Changes

- 8b2d697: Update `hono` to 4.13.18, which includes upstream security fixes.
- b6a3df0: Update `@hono/node-server` to 2.1.8.

## 1.1.1

### Patch Changes

- 38ffd27: The package now requires Node.js 24 or newer; Node 18, 20 and 22 are no longer supported. The Docker image now runs on Node 24 LTS.

## 1.1.0

### Minor Changes

- 97464d6: The separately deployed hosted connector now requires scoped Portal OAuth grants and returns permission challenges for unapproved tools. Deploy the companion Portal authorization service and reconnect hosted clients when upgrading. The npm stdio API-key flow is unchanged.

### Patch Changes

- a2d12f6: Update runtime dependencies and bound tool-input validation. Preserve large inline-image saves and previews with a bounded 64 MiB stdio request buffer when upgrading the MCP SDK.
- b7fc82f: API requests now include an `x-myarchitectai-source: mcp` header so usage from the MCP server can be reported separately. The header is only used for analytics and does not affect authentication or permissions.

## 1.0.0

### Major Changes

- 1d1f758: Remove the generic `mcp` binary alias; use `myarchitectai-mcp` or `npx @myarchitectai/mcp` instead. Add an OAuth-protected stateless Streamable HTTP server exposing the 12 existing API operations.

  The hosted connector delegates account checks and API execution to API Portal, keeping customer API keys and AWS/database credentials in Portal. Hosted paid calls are not retried automatically. The stdio API-key flow is unchanged.

### Patch Changes

- ecc6fc4: Preserve public content safety error codes, stable messages, billing metadata and request IDs in direct and hosted MCP results. Content policy violations and unavailable safety checks never trigger automatic retries, including HTTP 429/502 responses.

  Include retained policy charges in session spend without adding successful generation counts or output history. Persist charges, failure counts and balance alongside successful history, while keeping legacy state files readable.

## 0.2.0

### Minor Changes

- b37499a: Add auto prompts, image editing, texture changes, atmosphere controls, animation, 4K/8K upscaling and live balance lookup. Align input validation, USD accounting and request IDs with the current API, and keep timeouts active through streamed responses.
- d245c92: The `usage_summary` tool now reports a `failedGenerations` count alongside successful generations, and `lastKnownBalance` is updated from API error responses as well as successful calls.
- 8b42207: The `preview_image` and `save_image` tools now accept inline `data:` URIs and local file paths (absolute, `~`-prefixed, or `file://`) in addition to public HTTPS URLs. Images from these sources are loaded without any network request.
- d04dbc7: The `usage_summary` tool now includes a masked API key fingerprint (e.g. `…6789`) in both its structured output and human-readable text, so you can confirm which key is active without exposing the full secret.

### Patch Changes

- 66473ed: Fixed: when the MyArchitectAI API returns HTTP 200 with an error body, the client now throws a `RequestError` containing the actual error message, balance, and cost — instead of an `UpstreamError` with a generic "malformed success response" message.
- 5d7c6d1: Image fields in `render_exterior`, `render_interior`, `style_transfer`, and `upscale_4k` tools now document support for inline base64 data URIs (`data:image/<mime>;base64,<payload>`) in addition to public HTTPS URLs, so local images can be passed directly without hosting them remotely.
