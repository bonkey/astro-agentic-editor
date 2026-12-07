// @ts-check
import { closeSync, openSync, readSync, readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

/** Files that Astro serves as pages. */
const PAGE_EXTENSIONS = new Set(['.astro', '.md', '.mdx', '.mdoc', '.markdoc', '.html']);
/** Files that can hold a content collection entry. */
const CONTENT_EXTENSIONS = new Set(['.md', '.mdx', '.mdoc', '.markdoc', '.json', '.yaml', '.yml']);
/** The most files one content search reads. */
const MAX_CONTENT_FILES = 5000;
/** The part of a content file that holds its frontmatter. */
const FRONTMATTER_BYTES = 4096;

/**
 * @typedef {{ route?: string, params?: Record<string, string>, pageFile?: string, contentFiles?: string[] }} PageSources
 * @typedef {{ file: string, pattern: string[], score: number, params: Record<string, string> }} RouteMatch
 * @typedef {{ slug?: string, title?: string }} Frontmatter
 */

/**
 * The source files behind a page path, so an agent starts from the files instead of searching the project.
 * Paths are relative to `root`, with forward slashes.
 * @param {{ root: string, srcDir?: string, base?: string, pathname: string, title?: string }} options
 * @returns {PageSources}
 */
export function pageSources({ root, srcDir = join(root, 'src'), base = '/', pathname, title = '' }) {
  try {
    const url = normalizeUrl(pathname, base);
    if (url === null) return {};
    const segments = url === '/' ? [] : url.slice(1).split('/');
    const route = pageRoute(srcDir, root, segments);
    const content = contentFiles(srcDir, root, segments, title);
    return {
      ...(route ? { route: route.route, ...(Object.keys(route.params).length ? { params: route.params } : {}), pageFile: route.file } : {}),
      ...(content.length ? { contentFiles: content } : {}),
    };
  } catch {
    // The comment must still go through when the project has an unusual layout or a file it cannot read.
    return {};
  }
}

/** The page path without its query, hash, base path or trailing slash; null when it is not a path. */
function normalizeUrl(/** @type {string} */ pathname, /** @type {string} */ base) {
  if (typeof pathname !== 'string' || !pathname.startsWith('/')) return null;
  let path = pathname.split(/[?#]/, 1)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    // A malformed escape stays as it is.
  }
  path = path.replace(/\/index\.html$/i, '/');
  const prefix = normalizeBase(base);
  if (prefix && (path === prefix || path.startsWith(`${prefix}/`))) path = path.slice(prefix.length) || '/';
  return `/${path.split('/').filter(Boolean).join('/')}`;
}

/** The site base without a trailing slash, or an empty string for the root. */
function normalizeBase(/** @type {string} */ base) {
  if (!base || base === '/') return '';
  const path = base.startsWith('/') ? base : `/${base}`;
  return path.length > 1 ? path.replace(/\/+$/, '') : '';
}

/**
 * The page component that Astro uses for `segments`, with its route pattern and params.
 * @param {string} srcDir
 * @param {string} root
 * @param {string[]} segments
 * @returns {{ file: string, route: string, params: Record<string, string> } | null}
 */
function pageRoute(srcDir, root, segments) {
  const pagesDir = join(srcDir, 'pages');
  /** @type {{ file: string, pattern: string[] }[]} */
  const pages = [];
  walk(pagesDir, file => {
    if (!PAGE_EXTENSIONS.has(extname(file))) return;
    const pattern = routePattern(relative(pagesDir, file));
    if (pattern) pages.push({ file, pattern });
  });
  // A case-insensitive file system still serves a page whose URL has other capitalisation.
  for (const ignoreCase of [false, true]) {
    /** @type {RouteMatch[]} */
    const matches = [];
    for (const { file, pattern } of pages) {
      const match = matchRoute(pattern, segments, ignoreCase);
      if (match) matches.push({ file, pattern, ...match });
    }
    if (!matches.length) continue;
    matches.sort((a, b) => b.score - a.score || a.pattern.length - b.pattern.length || a.file.localeCompare(b.file));
    const best = matches[0];
    return { file: relativePath(root, best.file), route: routeText(best.pattern), params: best.params };
  }
  return null;
}

/** A page file's route pattern, from its path under `src/pages`, without its extension. */
function routePattern(/** @type {string} */ file) {
  const parts = posix(file).split('/');
  const name = parts.pop()?.replace(/\.[^.]+$/, '');
  if (!name || name.startsWith('_')) return null;
  // A path segment that starts with an underscore is private to Astro.
  if (parts.some(part => part.startsWith('_'))) return null;
  if (name !== 'index') parts.push(name);
  return parts;
}

/** The pattern as the agent sees it, such as `/posts/[slug]/`. */
function routeText(/** @type {string[]} */ pattern) {
  return pattern.length ? `/${pattern.join('/')}/` : '/';
}

/**
 * Whether `pattern` matches the URL segments, with the params it fills.
 * A static segment scores above a named param, which scores above a rest param.
 * @param {string[]} pattern
 * @param {string[]} segments
 * @param {boolean} ignoreCase
 * @returns {{ score: number, params: Record<string, string> } | null}
 */
function matchRoute(pattern, segments, ignoreCase) {
  /** @type {Record<string, string>} */
  const params = {};
  let literals = 0;
  for (let i = 0; i < pattern.length; i++) {
    const part = pattern[i];
    const rest = /^\[\.\.\.([^\]]+)\]$/.exec(part);
    if (rest) {
      if (i !== pattern.length - 1) return null;
      params[rest[1]] = segments.slice(i).join('/');
      return { score: 100 + literals * 10, params };
    }
    const param = /^\[([^\]]+)\]$/.exec(part);
    if (param) {
      if (i >= segments.length) return null;
      params[param[1]] = segments[i];
      continue;
    }
    literals++;
    const expected = ignoreCase ? part.toLowerCase() : part;
    const actual = ignoreCase ? segments[i]?.toLowerCase() : segments[i];
    if (expected !== actual) return null;
  }
  if (pattern.length !== segments.length) return null;
  const dynamic = pattern.some(part => part.startsWith('['));
  return { score: (dynamic ? 1000 : 2000) + literals * 10, params };
}

/**
 * Content entries that can be the page's source, best first.
 * Matches under `src/content` score higher, so a stray file with the same name elsewhere does not outrank the page's entry.
 * @param {string} srcDir
 * @param {string} root
 * @param {string[]} segments
 * @param {string} title
 * @returns {string[]}
 */
function contentFiles(srcDir, root, segments, title) {
  /** @type {{ file: string, score: number }[]} */
  const collections = [];
  /** @type {{ file: string, score: number }[]} */
  const others = [];
  let seen = 0;
  walk(srcDir, file => {
    if (!CONTENT_EXTENSIONS.has(extname(file))) return;
    if (seen++ >= MAX_CONTENT_FILES) return false;
    if (file.startsWith(`${join(srcDir, 'pages')}${sep}`)) return;
    const score = contentScore(file, srcDir, segments, title);
    if (score <= 0) return;
    (posix(relative(srcDir, file)).startsWith('content/') ? collections : others).push({ file, score });
  });
  const candidates = [...collections, ...others];
  if (!candidates.length) return [];
  candidates.sort((a, b) => b.score - a.score || a.file.length - b.file.length || a.file.localeCompare(b.file));
  const best = candidates[0].score;
  return candidates
    .filter(candidate => candidate.score >= best - 150)
    .slice(0, 3)
    .map(candidate => relativePath(root, candidate.file));
}

/**
 * How likely a file is the source of the page at `segments`. A zero means it is not a candidate.
 * @param {string} file
 * @param {string} srcDir
 * @param {string[]} segments
 * @param {string} title
 */
function contentScore(file, srcDir, segments, title) {
  const parts = posix(relative(srcDir, file)).split('/');
  const base = parts.pop()?.replace(/\.[^.]+$/, '') ?? '';
  if (!base) return 0;
  const content = parts[0] === 'content' && parts.length >= 2;
  const collection = content ? parts[1] : '';
  const entryParts = content ? parts.slice(2) : parts.slice(0);
  // A collection index stands for its directory, as an Astro route index does.
  if (base !== 'index') entryParts.push(base);
  const entry = entryParts.join('/');
  const url = segments.join('/');
  const last = segments.at(-1) ?? '';
  let score = 0;
  if (content) {
    if ((entry ? `${collection}/${entry}` : collection) === url) score = 1500;
    else if (entry === url) score = 1400;
    else if (base === last) score = 1000;
  } else {
    // Outside `src/content`, only a path that carries the page's own segments is a source; a shared basename is a note, not the page.
    if (entry === url || (url.includes('/') && entry.endsWith(`/${url}`))) score = 700;
  }
  const front = frontmatter(file);
  if (front.slug) {
    const slug = front.slug.replace(/^\/+|\/+$/g, '');
    if (slug === last || slug === url || slug === entry) score = Math.max(score, content ? 1300 : 600);
  }
  if (front.title && title) {
    const wanted = normalizeText(title);
    const found = normalizeText(front.title);
    if (found.length >= 3 && (wanted.includes(found) || found.includes(wanted))) score = Math.max(score, content ? 900 : 450);
  }
  return score;
}

/** The `slug` and `title` of a Markdown file's frontmatter, when it has one. */
function frontmatter(/** @type {string} */ file) {
  if (!['.md', '.mdx', '.mdoc', '.markdoc'].includes(extname(file))) return {};
  const head = readHead(file, FRONTMATTER_BYTES);
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
  if (!match) return {};
  /** @type {Frontmatter} */
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^(slug|title):\s*(.*)$/.exec(line);
    if (!field) continue;
    const value = field[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    if (value) data[/** @type {'slug' | 'title'} */ (field[1])] = value;
  }
  return data;
}

/** The first `bytes` of a file as text, or an empty string when it cannot be read. */
function readHead(/** @type {string} */ file, /** @type {number} */ bytes) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.toString('utf8', 0, read);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Lower-cased text without repeated whitespace, for comparing titles. */
function normalizeText(/** @type {string} */ text) {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** `file` with forward slashes. */
function posix(/** @type {string} */ file) {
  return file.split(sep).join('/');
}

/** `file` relative to `root`, with forward slashes. */
function relativePath(/** @type {string} */ root, /** @type {string} */ file) {
  return posix(relative(root, file));
}

/**
 * Calls `visit` for every file under `dir`, in path order. Hidden directories, `node_modules` and symlinks stay out.
 * `visit` returning false stops the walk.
 * @param {string} dir
 * @param {(file: string) => false | void} visit
 */
function walk(dir, visit) {
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const file = join(dir, entry.name);
    if (entry.isDirectory()) walk(file, visit);
    else if (entry.isFile() && visit(file) === false) return;
  }
}
