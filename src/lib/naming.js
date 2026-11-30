// Smart Naming: turns page/media metadata into a safe file name + folder,
// driven by a TOML configuration with per-site [[rule]] entries.

import { parseToml } from './toml.js';
import { domainMatches, siteName } from './util.js';

export const DEFAULT_SMART_NAMING = `# OpenGrab Smart Naming
#
# Variables you can use in a template:
#   %title     the page or video title
#   %hostname  the site name (e.g. youtube.com)
#   %selector  text of the first element matching the rule's CSS selector
#   %quality   chosen quality (e.g. 1080p)   %date  today (YYYY-MM-DD)
#
# Rules are checked from top to bottom; the first rule whose "url" matches wins.

[default]
template = "%title"
max_length = 64

# Example rule — remove the leading "#" characters to enable it.
# [[rule]]
# url = "example.com"                # site to match (subdomains included)
# template = "%hostname - %title"
# max_length = 100
# selector = "h1"                    # CSS selector used by %selector
# directory = "Example"              # subfolder for this site
# force_doc_title = false            # true = use the page <title> instead of og:title
# replace = [["\\\\s*\\\\|.*$", ""], ["(\\\\d+)x(\\\\d+)", "$1-$2"]]   # [regex, replacement] pairs
`;

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Makes one path segment safe on Windows, macOS and Linux. */
export function sanitizeSegment(name, fallback = 'video') {
  let s = String(name ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/[~]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (!s) s = fallback;
  if (RESERVED.test(s)) s = '_' + s;
  return s;
}

/** Truncates by code points without splitting surrogate pairs; avoids trailing separators. */
export function truncate(s, max) {
  if (!max || max <= 0) return s;
  const cps = Array.from(s);
  if (cps.length <= max) return s;
  return cps.slice(0, max).join('').replace(/[\s.\-_,;]+$/, '');
}

export function sanitizePath(path) {
  return String(path || '')
    .split(/[\\/]+/)
    .map((p) => p.trim())
    .filter((p) => p && p !== '.' && p !== '..')
    .map((p) => sanitizeSegment(p, '_'))
    .join('/');
}

/** Parses and validates a Smart Naming config. Returns { ok, config, error }. */
export function parseSmartNaming(text) {
  try {
    const t = parseToml(text || '');
    const def = t.default ?? {};
    if (typeof def !== 'object' || Array.isArray(def)) throw new Error('[default] must be a table');
    const rules = t.rule ?? [];
    if (!Array.isArray(rules)) throw new Error('Use [[rule]] (double brackets) for rules');
    rules.forEach((r, idx) => {
      if (typeof r.url !== 'string' || !r.url) throw new Error(`Rule #${idx + 1} needs a "url"`);
      if (r.replace != null) {
        if (!Array.isArray(r.replace)) throw new Error(`Rule #${idx + 1}: "replace" must be an array of [regex, replacement] pairs`);
        for (const p of r.replace) {
          if (!Array.isArray(p) || p.length !== 2) throw new Error(`Rule #${idx + 1}: each replace entry must be [regex, replacement]`);
          try { new RegExp(p[0], 'g'); } catch (e) { throw new Error(`Rule #${idx + 1}: invalid regex ${JSON.stringify(p[0])}: ${e.message}`); }
        }
      }
    });
    if (def.replace != null) {
      if (!Array.isArray(def.replace)) throw new Error('[default] "replace" must be an array of pairs');
      for (const p of def.replace) new RegExp(p[0], 'g');
    }
    return {
      ok: true,
      config: {
        template: typeof def.template === 'string' ? def.template : '%title',
        maxLength: Number.isFinite(def.max_length) ? def.max_length : 64,
        replace: def.replace || [],
        rules: rules.map((r) => ({
          url: r.url,
          template: typeof r.template === 'string' ? r.template : null,
          maxLength: Number.isFinite(r.max_length) ? r.max_length : null,
          selector: typeof r.selector === 'string' ? r.selector : null,
          directory: typeof r.directory === 'string' ? r.directory : null,
          forceDocTitle: r.force_doc_title === true,
          replace: r.replace || [],
        })),
      },
    };
  } catch (e) {
    return { ok: false, error: e.message, line: e.line ?? null };
  }
}

/** Finds the first rule matching `pageUrl` (domain suffix match, or substring/regex for full URLs). */
export function findRule(config, pageUrl) {
  let host = '';
  try { host = new URL(pageUrl).hostname; } catch { /* ignore */ }
  for (const r of config?.rules ?? []) {
    const u = r.url.trim();
    if (u.startsWith('/') && u.endsWith('/') && u.length > 2) {
      try { if (new RegExp(u.slice(1, -1)).test(pageUrl)) return r; } catch { /* ignore */ }
      continue;
    }
    if (/[/:]/.test(u)) {
      if (pageUrl.includes(u)) return r;
      continue;
    }
    if (host && domainMatches(host, u)) return r;
  }
  return null;
}

/** Strips common " - YouTube" style suffixes from document titles. */
export function cleanTitle(title, hostname) {
  let t = String(title || '').replace(/^\(\d+\+?\)\s*/, '').trim(); // "(3) Title" notification counts
  // Drop a trailing " - Site Name" / " | Site" / "_Site" segment that mentions the site.
  const labels = siteName(hostname).split('.').slice(0, -1).filter((l) => l.length > 2);
  for (const label of labels) {
    const esc = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\s*[-|–—•·:_]\\s*[^-|–—•·:_]{0,40}(?<![a-z0-9])${esc}(?![a-z0-9])[^-|–—•·:_]{0,40}$`, 'i');
    const next = t.replace(re, '').trim();
    if (next) t = next;
  }
  return t.trim();
}

/**
 * Builds the final relative file path (without extension).
 * @param {object} meta { title, docTitle, ogTitle, pageUrl, selectorText, quality }
 * @param {object} config parsed smart naming config
 * @param {string} subdir general download subfolder from settings
 */
export function buildName(meta, config, subdir = '') {
  config = config || parseSmartNaming(DEFAULT_SMART_NAMING).config;
  const pageUrl = meta.pageUrl || '';
  let host = '';
  try { host = new URL(pageUrl).hostname; } catch { /* ignore */ }
  const rule = findRule(config, pageUrl);
  const template = rule?.template || config.template || '%title';
  const maxLength = rule?.maxLength ?? config.maxLength ?? 64;

  let title = meta.title;
  if (rule?.forceDocTitle && meta.docTitle) title = meta.docTitle;
  if (!title) title = meta.ogTitle || meta.docTitle || '';
  title = cleanTitle(title, host);

  const today = new Date();
  const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  let name = template
    .replace(/%title/g, title)
    .replace(/%hostname/g, siteName(host))
    .replace(/%selector/g, (meta.selectorText || '').trim())
    .replace(/%quality/g, meta.quality || '')
    .replace(/%date/g, date);

  for (const [re, rep] of [...(config.replace || []), ...(rule?.replace || [])]) {
    try { name = name.replace(new RegExp(re, 'g'), rep); } catch { /* validated earlier */ }
  }
  name = name.replace(/\s+/g, ' ').replace(/^[\s\-_|]+|[\s\-_|]+$/g, '');
  if (!name) name = meta.fallback || siteName(host) || 'video';
  name = truncate(sanitizeSegment(name), maxLength);
  name = sanitizeSegment(name);

  const dir = [sanitizePath(subdir), sanitizePath(rule?.directory || '')].filter(Boolean).join('/');
  return { name, directory: dir, rule };
}

export function joinPath(directory, name, ext) {
  const file = ext ? `${name}.${ext}` : name;
  return directory ? `${directory}/${file}` : file;
}
