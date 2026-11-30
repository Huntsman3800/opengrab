# Contributing to OpenGrab

Thanks for helping! Bug reports, site fixes, translations and code are all welcome.

## Reporting a problem

Use **Report a problem** on a failed download, or **No video? → Report missing media** in the panel. Both open a pre-filled issue that you can edit before submitting. Please include the site and what you expected to happen. Only include a page URL if you're comfortable sharing it.

## Site rules (no code needed)

[`rules/rules.json`](rules/rules.json) is fetched by every OpenGrab install twice a day. Each entry matches one or more domains:

| Key | Effect |
|---|---|
| `audioOnly` | Treat the site as audio-only (downloads become MP3 by default) |
| `disabled` | Turn detection off on the site |
| `allowSmall` | Also list small files (normally < 400 KB video / 150 KB audio are ignored) |
| `dashAsHls` | Fetch DASH as HLS (`true` = swap `.mpd` → `.m3u8`, or `{ "from": regex, "to": replacement }`) |
| `dedupe` | Treat the same file with different query strings as one item |
| `discoveryOrder` | List items in the order they were found |
| `skipPreview` | Don't load a video preview |
| `stripQuery` | `true` or a list of query parameters to remove from media URLs |

YouTube settings:

| Key | Effect |
|---|---|
| `youtube.strategies` | Order to try: `"app"` (imitate official apps) and/or `"ytjs"` (YouTube.js with signature decoding) |
| `youtube.clients` | App clients for `"app"`, tried in order (name, id, version, user agent, context) |
| `clients[].needsVisitorData` | Send a visitor ID issued by youtube.com with this client (the one from the user's YouTube tab, or a fresh anonymous one) |
| `clients[].preferHls` | Download through YouTube's HLS stream even when the client's direct links work |
| `clients[].disabled` | Skip this client |
| `youtube.ytjsClients` | YouTube.js client names for `"ytjs"`, tried in order (e.g. `TV_SIMPLY`, `IOS`) |
| `youtube.chunkSize` | Download chunk size in bytes |

When YouTube breaks downloads, reordering strategies or updating a client here usually fixes it for everyone. The diagnostic log (Settings → Diagnostics) shows what each client got back, which is the quickest way to see what changed.

The file is strictly validated — unknown keys are ignored and values are type-checked.

## Translations

1. Copy `src/_locales/en/messages.json` to `src/_locales/<language>/messages.json` (e.g. `de`, `pt_BR`, `zh_CN`).
2. Translate each `"message"` value. Keep `$1`, `$2`… placeholders as they are.
3. Open a pull request.

English strings live in the code (`t('key', 'English text')` and `data-i18n` attributes); `node scripts/extract-i18n.mjs` regenerates the English file.

## Code

- Plain JavaScript ES modules, no bundler. `npm run build` copies `src/` into `dist/chrome` (MV3) and `dist/firefox` (MV2 with persistent background page and native sidebar).
- Please run `npm test` and `npm run test:e2e` before sending a pull request.
- Keep it free of tracking, remote code and DRM circumvention — those won't be merged.
