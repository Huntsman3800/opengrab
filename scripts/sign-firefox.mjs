// Gets the Firefox build signed by Mozilla for self-distribution ("unlisted" on
// addons.mozilla.org), so regular Firefox can install it permanently.
//
//   npm run sign:firefox
//
// Needs free AMO API credentials (JWT issuer + JWT secret) from
// https://addons.mozilla.org/developers/addon/api/key/ — read from WEB_EXT_API_KEY and
// WEB_EXT_API_SECRET, or asked for here with the typing hidden. They're handed to web-ext through
// its environment only and never written to disk.
//
// Output: dist/opengrab-firefox-<version>-signed.xpi
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, mkdirSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const source = join(dist, 'firefox');
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

// Piped (non-terminal) input: lines are read once and handed out one per question.
let pipedLines = null;
async function nextPipedLine() {
  if (!pipedLines) {
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) text += chunk;
    pipedLines = text.split(/\r?\n/);
  }
  return (pipedLines.shift() || '').trim();
}

/** Reads one line from the terminal without showing what is typed or pasted. */
function askHidden(question) {
  process.stdout.write(question);
  if (!process.stdin.isTTY) return nextPipedLine().then((v) => { process.stdout.write('\n'); return v; });
  return new Promise((resolve) => {
    const stdin = process.stdin;
    let value = '';
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    const done = () => {
      stdin.setRawMode(false);
      stdin.removeListener('data', onData);
      stdin.pause();
      process.stdout.write('\n');
      resolve(value.trim());
    };
    const onData = (chunk) => {
      // Ignore bracketed-paste markers some terminals add around pasted text.
      for (const c of chunk.replace(/\x1b\[20[01]~/g, '')) {
        if (c === '\r' || c === '\n') return done();
        if (c === '\u0003') { stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130); } // Ctrl+C
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else if (c >= ' ') value += c;
      }
    };
    stdin.on('data', onData);
    stdin.resume();
  });
}

if (!existsSync(join(source, 'manifest.json'))) {
  console.error('No Firefox build found. Run: node scripts/build.mjs firefox');
  process.exit(1);
}

console.log(`Signing OpenGrab ${version} for Firefox (self-distributed).`);
console.log('Credentials: https://addons.mozilla.org/developers/addon/api/key/ — nothing you type is shown.\n');
const apiKey = process.env.WEB_EXT_API_KEY || await askHidden('JWT issuer: ');
const apiSecret = process.env.WEB_EXT_API_SECRET || await askHidden('JWT secret: ');
if (!apiKey || !apiSecret) {
  console.error('Both values are needed.');
  process.exit(1);
}

// Human-readable source for Mozilla's reviewers (the bundled FFmpeg and YouTube.js are minified
// builds of their upstream releases; `npm install && npm run build` recreates the add-on).
const sourceZip = join(dist, `opengrab-source-${version}.zip`);
execFileSync('git', ['archive', '--format=zip', '-o', sourceZip, 'HEAD'], { cwd: root });

const artifacts = join(dist, 'signed');
rmSync(artifacts, { recursive: true, force: true });
mkdirSync(artifacts, { recursive: true });

const webExt = join(root, 'node_modules', 'web-ext', 'bin', 'web-ext.js');
const args = [webExt, 'sign', '--channel', 'unlisted', '--source-dir', source, '--artifacts-dir', artifacts,
  '--upload-source-code', sourceZip, '--approval-timeout', String(30 * 60e3)];
const code = await new Promise((resolve) => {
  const child = spawn(process.execPath, args, {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, WEB_EXT_API_KEY: apiKey, WEB_EXT_API_SECRET: apiSecret },
  });
  child.on('exit', (c) => resolve(c ?? 1));
});
if (code !== 0) {
  console.error(`\nSigning didn't finish (web-ext exited with code ${code}); the messages above say why.`);
  process.exit(code);
}
const signed = readdirSync(artifacts).find((f) => f.endsWith('.xpi'));
if (!signed) {
  console.error('web-ext finished, but no signed file was saved.');
  process.exit(1);
}
const out = join(dist, `opengrab-firefox-${version}-signed.xpi`);
copyFileSync(join(artifacts, signed), out);
console.log(`\nSigned file: ${out}`);
