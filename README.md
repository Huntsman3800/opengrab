<p align="center"><img src="src/icons/active-128.png" width="96" alt="OpenGrab logo"></p>

<h1 align="center">OpenGrab</h1>

<p align="center"><b>A free, open-source video &amp; audio downloader for Chrome, Edge and Firefox.</b><br>
Works on almost any website — direct files, HLS (<code>.m3u8</code>), DASH (<code>.mpd</code>) and YouTube — entirely inside your browser.<br>
No accounts, no premium tier, no tracking.</p>

---

## Features

**Detection**
- Finds video and audio automatically by watching the page's network traffic; the toolbar icon lights up and shows a count when media is found.
- Direct files (MP4, WebM, MKV, MOV, MP3, M4A, …), **HLS**, **DASH** and **YouTube**.
- Every available quality is listed (e.g. `MP4 - 1920x1080`), with thumbnail, title, duration, size, a type tag (`http` / `hls` / `mpd` / `fmt`) and a subtitles indicator.
- Dedicated support for **YouTube** (incl. Shorts, live and embeds on other sites), **Vimeo**, **Facebook / Instagram / Threads**, **Twitter/X**, **VK**, **OK.ru** and **Bilibili**; everything else (Kick, TwitCasting, Twitch, TED, news sites, …) works through generic HLS/DASH detection.
- **Site rules update remotely** (from this repository) without a new release: audio-only sites, disabled sites, small-file detection, DASH→HLS, de-duplication, discovery order, preview skipping, query-string stripping — plus the YouTube client settings.
- **DRM detection**: protected media is marked ⚠️ DRM and isn't downloaded. A page is flagged only when it actually requests a DRM licence; OpenGrab never tries to decrypt anything.
- Media preview (short video, still image, or off), Smart / Newest / Oldest sorting, dismissible items.
- **"No video?" helper** with tips, *Force detection* (reload + clear the site's cookies/cache) and *Report missing media*.
- **Diagnostic log** (Settings → Diagnostics): a step-by-step record of detection, each YouTube client tried, link checks and download errors, with Copy and Save buttons for bug reports. Cookies, sign-in headers, signatures, tokens and the IP address inside stream links are masked, and the log lives in memory only.

**Downloading**
- One-click download at your preferred quality, or pick a format from the drop-down.
- **Rename**, **Download As…**, **Download Audio** (→ MP3), **Download Audio & Video**, **Copy URL**, **Details**.
- Per-website **"Always"** defaults: Always Download As…, Always copy URL, Always audio only, Always MKV.
- Runs entirely in the browser — **no companion app**. Requests reuse the page's cookies and headers (Referer, Origin, …), so videos behind a login or a referrer check still download.
- Queue with configurable parallel downloads (default 6), **Throttle YouTube** (one at a time), live progress with speed, **Stop**, **Cancel**, **Retry**, **Open source tab**; the same item can't be queued twice and duplicate names get a ` (1)` suffix.
- **HLS**: AES-128 and SAMPLE-AES (clear-key) decryption, segment validation with broken-segment skipping, **live stream recording**.
- **Long downloads** (movies, streams of several hours): the first segment is checked before anything else, so a stream that can't be downloaded fails within seconds with the reason (refused, missing, an error page instead of video, decryption key…), not at 99 %. Links that expire mid-download are replaced from a freshly fetched playlist or manifest, network hiccups and brief server throttling are waited out, and the format is read from the data itself, not from file names.
- **DASH**: separate video and audio are combined into one file.
- Clear error messages (download failed / interrupted / DRM / YouTube rate-limited) with an optional problem report.

**Formats & conversion** — in-browser **FFmpeg (WebAssembly)**: MP4 by default, **MKV** on request (WebM sources become MKV), streams copied without re-encoding, audio-only → **MP3** (128 kbps, 48 kHz). Output is streamed to disk, so large files don't need to fit in memory.

**Languages & subtitles** — prefer original audio, ordered preferred audio languages, and **subtitles embedded in the file** on every site, with ordered preferred subtitle languages (180+ language codes).

**Smart Naming** — a TOML rules editor with syntax highlighting and live validation: file-name template (`%title`, `%hostname`, `%selector`, `%quality`, `%date`), maximum length, and per-site rules with CSS `selector`, `directory`, `force_doc_title` and regex `replace`.

**Interface** — toolbar popup or **sidebar** (Firefox's native sidebar, Chrome/Edge side panel), Light/Dark/System theme, three window and text sizes, right-click menu with up to 12 detected items, keyboard shortcuts (<kbd>Alt</kbd>+<kbd>↓</kbd> download, <kbd>Alt</kbd>+<kbd>↑</kbd> open the panel; <kbd>Ctrl</kbd>+<kbd>Shift</kbd> on macOS), desktop notifications, optional local download history.

## Install

Grab the latest files from the [**Releases**](https://github.com/Huntsman3800/opengrab/releases) page.

**Chrome / Edge / Brave / Opera**
1. Download `opengrab-chrome-<version>.zip` and unzip it somewhere permanent.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder.

**Firefox**
- Download `opengrab-firefox-<version>.xpi` and open it in Firefox (or drag it onto a Firefox window), then click **Add**. It's signed by Mozilla, so it installs like any other add-on and stays installed. To update, install the new version's file the same way.

> **Why isn't OpenGrab on the Chrome Web Store?** Google's store policy forbids extensions that download from YouTube. OpenGrab includes YouTube support, so it's distributed here instead.

## Responsible use

OpenGrab is for saving media you have the right to save: your own videos, public-domain and Creative Commons works, and anything the copyright holder or the website allows you to download.

**By downloading or using OpenGrab, you accept that using it lawfully is your responsibility.** Don't use it to:
- copy, share or sell media you don't have the rights to, or otherwise infringe copyright;
- get around DRM, paywalls, subscriptions or other access controls (OpenGrab doesn't break DRM and never will);
- break the terms of service of the websites you use, or the laws where you live.

The authors and contributors don't endorse unlawful use and aren't responsible for how OpenGrab is used. It comes with no warranty of any kind (see [LICENSE](LICENSE)).

<sub>This section sets out how OpenGrab is meant to be used. It isn't an extra licence condition: your rights under the GPL, including to run, study, change and share the software, stay the same.</sub>

## Privacy

- No tracking, analytics or browsing-data collection. Downloads happen entirely in your browser.
- Download history is **off by default** and, when turned on, stays on your computer.
- The only network request OpenGrab makes on its own is fetching updated site rules from this repository (strictly validated; only a fixed set of switches can change).
- For a YouTube video you open, OpenGrab asks YouTube for the video's streams the way YouTube's own apps do — without your cookies or sign-in.
- Problem reports open a pre-filled GitHub issue that you review — and can edit or abandon — before anything is sent.
- The diagnostic log is never sent anywhere; it's cleared when the browser closes, and you decide what to paste into a report.

## Limitations

- **DRM-protected media** (Netflix, Disney+, Spotify, many paid platforms and some Vimeo videos) can't be downloaded. OpenGrab detects it and says so; it will never try to break DRM.
- YouTube changes its internals regularly. OpenGrab has two independent ways in: imitating official YouTube apps (first the visionOS app, which YouTube currently serves every quality to, with a visitor ID issued by youtube.com — the one from your YouTube tab when there is one; no cookies or sign-in are used), and [YouTube.js](https://github.com/LuanRT/YouTube.js) with signature decoding (YouTube's own player code runs inside the YouTube page, never with extension privileges). Every candidate's links are test-fetched before use; formats YouTube refuses are dropped, and when the direct links are refused but YouTube's HLS stream works, that is used instead. The order and client lists live in [`rules/rules.json`](rules/rules.json), so a fix reaches every install within 12 hours.
- If YouTube refuses every high-quality link for a video, OpenGrab offers the best quality that still works and says so on the item.
- Age-restricted YouTube videos aren't supported yet: OpenGrab doesn't use your YouTube sign-in.
- Live DASH streams aren't recordable yet (live HLS is).
- Interface is English-only for now — translations are very welcome (see [CONTRIBUTING.md](CONTRIBUTING.md)).

## Building from source

Requires Node.js 20+.

```sh
npm install
npm run build          # dist/chrome and dist/firefox
npm run package        # + dist/opengrab-chrome-<v>.zip and dist/opengrab-firefox-<v>.xpi
```

## Testing

```sh
npm test                     # unit tests (parsers, naming, selection)
npx playwright install chromium
npm run fixtures             # generates test media with the bundled FFmpeg
npm run test:e2e             # local HLS/DASH/AES/live/MKV/MP3/header-replay, 2.5-hour and broken-stream tests in Chromium
npm run test:e2e -- --online # + real YouTube downloads
npm run test:naming          # real on-disk file names, subfolders, duplicate suffixes
npm run test:firefox         # same scenarios in an installed Firefox (WebDriver BiDi)
npm run test:sites           # real websites in Microsoft Edge (needs internet)
```

## Project layout

```
src/background/   detection, media store, manifest analysis, YouTube/Vimeo, downloads, menus
src/engine/       download engine: queue, HLS/DASH/YouTube jobs, AES, FFmpeg worker (offscreen doc / Firefox bg page)
src/content/      page metadata (isolated world) + site extractors (main world)
src/ui/           panel (popup / sidebar)
src/pages/        settings, history, details, Smart Naming editor, help
src/lib/          parsers (M3U8, MPD, XML, TOML), naming, rules, settings, RPC
rules/rules.json  remotely-updated site rules and YouTube client settings
```

## Publishing (maintainers)

1. Set `GITHUB_REPO` in [`src/lib/config.js`](src/lib/config.js) to `<owner>/<repo>` — this enables remote rule updates and points the Report / Help translate links at your repository.
2. `npm run package`, then attach both files to a GitHub release.
3. Firefox: `npm run sign:firefox` gets the build signed by Mozilla as a self-distributed (*unlisted*) add-on, so regular Firefox can install it; attach `dist/opengrab-firefox-<v>-signed.xpi` to the release. It needs free API credentials from [addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key/) (asked for with the typing hidden, never saved). Each signed version number can only be used once.
4. Edge: optionally submit to [Edge Add-ons](https://partner.microsoft.com/dashboard/microsoftedge/).

## License

[GPL-3.0-or-later](LICENSE). Includes [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) (GPL-2.0-or-later) and [YouTube.js](https://github.com/LuanRT/YouTube.js) (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Please read [Responsible use](#responsible-use).
