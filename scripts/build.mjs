// Builds dist/chrome (MV3, also used for Edge) and dist/firefox (MV2 with persistent background
// page + native sidebar). Usage: node scripts/build.mjs [chrome|firefox] [--zip]
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipDir } from './zip.mjs';
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const args = process.argv.slice(2);
const targets = args.filter((a) => !a.startsWith('--'));
const wantZip = args.includes('--zip');
const testBuild = args.includes('--test');
const which = targets.length ? targets : ['chrome', 'firefox'];

// Fail fast on syntax errors anywhere in the source.
(function checkSyntax(dir) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) checkSyntax(p);
    else if (p.endsWith('.js')) {
      try { execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' }); } catch (e) {
        console.error(`Syntax error in ${p}:
${e.stderr}`);
        process.exit(1);
      }
    }
  }
})(join(root, 'src'));

const ffmpegDir = join(root, 'node_modules', '@ffmpeg', 'core', 'dist', 'esm');
if (!existsSync(join(root, 'node_modules', 'youtubei.js', 'bundle', 'browser.js'))) {
  console.error('Missing youtubei.js — run "npm install" first.');
  process.exit(1);
}
if (!existsSync(join(ffmpegDir, 'ffmpeg-core.wasm'))) {
  console.error('Missing @ffmpeg/core — run "npm install" first.');
  process.exit(1);
}

function copyCommon(out) {
  try {
    rmSync(out, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    console.error(`Could not clear ${out} (${e.code}). If the browser has it open as an unpacked/temporary extension, the files may be locked — close the browser or remove the extension, then build again.`);
    process.exit(1);
  }
  mkdirSync(out, { recursive: true });
  cpSync(join(root, 'src'), out, { recursive: true, filter: (p) => !p.endsWith('manifest.json') || dirname(p) !== join(root, 'src') });
  mkdirSync(join(out, 'rules'), { recursive: true });
  cpSync(join(root, 'rules', 'rules.json'), join(out, 'rules', 'rules.json'));
  mkdirSync(join(out, 'vendor', 'ffmpeg'), { recursive: true });
  cpSync(join(ffmpegDir, 'ffmpeg-core.js'), join(out, 'vendor', 'ffmpeg', 'ffmpeg-core.js'));
  cpSync(join(ffmpegDir, 'ffmpeg-core.wasm'), join(out, 'vendor', 'ffmpeg', 'ffmpeg-core.wasm'));
  // YouTube.js (MIT) — self-contained browser bundle, loaded on demand by the engine.
  const ytDir = join(root, 'node_modules', 'youtubei.js');
  mkdirSync(join(out, 'vendor', 'youtubei'), { recursive: true });
  // (The source map isn't shipped, so drop the comment that points to it.)
  const ytBundle = readFileSync(join(ytDir, 'bundle', 'browser.js'), 'utf8').replace(/\n\/\/# sourceMappingURL=[^\n]*\s*$/, '\n');
  writeFileSync(join(out, 'vendor', 'youtubei', 'youtubei.js'), ytBundle);
  cpSync(join(ytDir, 'LICENSE'), join(out, 'vendor', 'youtubei', 'LICENSE'));
  cpSync(join(root, 'LICENSE'), join(out, 'LICENSE'));
  if (existsSync(join(root, 'THIRD_PARTY_NOTICES.md'))) cpSync(join(root, 'THIRD_PARTY_NOTICES.md'), join(out, 'THIRD_PARTY_NOTICES.md'));
}

function baseManifest() {
  const m = JSON.parse(readFileSync(join(root, 'src', 'manifest.json'), 'utf8'));
  m.version = pkg.version;
  const repo = /GITHUB_REPO = '([^']+)'/.exec(readFileSync(join(root, 'src', 'lib', 'config.js'), 'utf8'))?.[1];
  m.homepage_url = repo && !repo.startsWith('YOUR-') ? `https://github.com/${repo}` : 'https://github.com/';
  return m;
}

function buildChrome() {
  const out = join(root, 'dist', 'chrome');
  copyCommon(out);
  rmSync(join(out, 'background', 'background.html'), { force: true });
  const m = baseManifest();
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(m, null, 2));
  return out;
}

function buildFirefox() {
  const out = join(root, 'dist', testBuild ? 'firefox-test' : 'firefox');
  copyCommon(out);
  rmSync(join(out, 'engine', 'engine.html'), { force: true });
  const c = baseManifest();
  const m = {
    manifest_version: 2,
    name: c.name,
    short_name: c.short_name,
    version: c.version,
    description: c.description,
    default_locale: c.default_locale,
    homepage_url: c.homepage_url,
    icons: c.icons,
    browser_action: { ...c.action, default_area: 'navbar' },
    sidebar_action: {
      default_panel: 'ui/popup.html?mode=sidebar',
      default_title: 'OpenGrab',
      default_icon: c.action.default_icon,
      open_at_install: false,
    },
    background: { page: 'background/background.html', persistent: true },
    // Firefox 128+ supports world: MAIN in manifest content scripts.
    content_scripts: c.content_scripts,
    permissions: [
      'webRequest', 'webRequestBlocking', 'downloads', 'downloads.open', 'storage', 'unlimitedStorage', 'tabs',
      'webNavigation', 'menus', 'notifications', 'alarms', 'browsingData', 'clipboardWrite', '<all_urls>',
    ],
    commands: {
      _execute_browser_action: c.commands._execute_action,
      'default-action': c.commands['default-action'],
    },
    options_ui: { page: 'pages/options.html', open_in_tab: true },
    content_security_policy: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    incognito: 'spanning',
    browser_specific_settings: {
      gecko: {
        id: 'opengrab@opengrab',
        strict_min_version: '140.0',
        data_collection_permissions: { required: ['none'] },
      },
      gecko_android: { strict_min_version: '142.0' },
    },
  };
  if (testBuild) addTestBridge(out, m);
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(m, null, 2));
  return out;
}

// Test builds only: a bridge so automated tests can talk to the extension from a local page.
function addTestBridge(out, m) {
  mkdirSync(join(out, 'test'), { recursive: true });
  cpSync(join(root, 'tests', 'e2e', 'bridge', 'content.js'), join(out, 'test', 'bridge-content.js'));
  cpSync(join(root, 'tests', 'e2e', 'bridge', 'background.js'), join(out, 'test', 'bridge-background.js'));
  m.content_scripts.push({ matches: ['http://127.0.0.1/*'], js: ['test/bridge-content.js'], run_at: 'document_start' });
  const bg = join(out, 'background', 'background.html');
  writeFileSync(bg, readFileSync(bg, 'utf8').replace('</body>', '<script src="../test/bridge-background.js"></script>\n</body>'));
  m.name = `${m.name} (TEST BUILD)`;
}

for (const t of which) {
  const out = t === 'firefox' ? buildFirefox() : buildChrome();
  console.log(`Built ${t} -> ${out}`);
  if (wantZip) {
    const ext = t === 'firefox' ? 'xpi' : 'zip';
    const file = join(root, 'dist', `opengrab-${t}-${pkg.version}.${ext}`);
    try {
      const n = zipDir(out, file);
      console.log(`  packaged ${n} files -> ${file}`);
    } catch (e) {
      if (e.code !== 'EBUSY' && e.code !== 'EPERM' && e.code !== 'UNKNOWN') throw e;
      console.error(`  ! Could not write ${file} — it is in use (probably loaded as a temporary add-on in Firefox).\n    Remove it in about:debugging, or load ${join(out, 'manifest.json')} instead, then rebuild.`);
      process.exitCode = 1;
    }
  }
}
