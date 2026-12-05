// @ts-check
/**
 * The panel shows an agent's reply as Markdown. This turns the subset that agents write into HTML.
 * The text is escaped first, so a reply can only produce the tags this module emits.
 */

/** @param {string} text */
const escape = text =>
  text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);

/** A URL that a reply may link to: anything else stays text, so `javascript:` never becomes a link. @param {string} url */
const href = url => (/^(https?:|mailto:)/i.test(url) ? url : null);

/** Emphasis inside plain text, which holds no links or code spans. @param {string} text escaped text */
const format = text =>
  text
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/_([^_]+)_/g, '<em>$1</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');

const LINK = /\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))*)\)/g;

/** @param {string} text escaped text without code spans */
function emphasis(text) {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(LINK)) {
    out += format(text.slice(last, match.index));
    const target = href(match[2]);
    out += target
      ? `<a href="${target}" target="_blank" rel="noreferrer">${format(match[1])}</a>`
      : format(match[0]);
    last = match.index + match[0].length;
  }
  return out + format(text.slice(last));
}

/** Inline Markdown in already-escaped text. Code spans keep their content as written, so nothing inside them is parsed. @param {string} text */
function inline(text) {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(/`([^`]+)`/g)) {
    out += emphasis(text.slice(last, match.index)) + `<code>${match[1]}</code>`;
    last = match.index + match[0].length;
  }
  return out + emphasis(text.slice(last));
}

/** @param {string} text @returns {string} the HTML for one line of inline Markdown */
const line = text => inline(escape(text));

const MARKER = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const FENCE = /^\s{0,3}(```|~~~)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s*>/;

/** @param {string} text */
const startsBlock = text => FENCE.test(text) || HEADING.test(text) || RULE.test(text) || MARKER.test(text) || QUOTE.test(text);

/**
 * A list at `indent`, its items as lines up to the first line that ends it.
 * @param {string[]} lines
 * @param {number} start
 * @param {number} indent
 * @returns {[string, number]}
 */
function list(lines, start, indent) {
  const ordered = !/^[-*+]/.test(MARKER.exec(lines[start])?.[2] ?? '-');
  const tag = ordered ? 'ol' : 'ul';
  /** @type {{ text: string[], children: string[] }[]} */
  const items = [];
  let i = start;
  while (i < lines.length) {
    const match = MARKER.exec(lines[i]);
    if (!match || match[1].length < indent) break;
    // A deeper marker opens a list inside the item above it.
    if (match[1].length > indent) {
      const [html, next] = list(lines, i, match[1].length);
      if (items.length) items.at(-1)?.children.push(html);
      else items.push({ text: [], children: [html] });
      i = next;
      continue;
    }
    if (/^[-*+]/.test(match[2]) === ordered) break;
    items.push({ text: [match[3]], children: [] });
    i++;
    // Lines without a marker continue the item, as they do in Markdown.
    while (i < lines.length && lines[i].trim() && !MARKER.test(lines[i]) && !startsBlock(lines[i])) {
      items.at(-1)?.text.push(lines[i].trim());
      i++;
    }
  }
  const html = `<${tag}>${items
    .map(item => `<li>${line(item.text.join(' '))}${item.children.join('')}</li>`)
    .join('')}</${tag}>`;
  return [html, i];
}

/**
 * The HTML for a reply, which the panel inserts as a block. Raw HTML in the reply stays text.
 * @param {string} text
 * @returns {string}
 */
export function markdown(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  /** @type {string[]} */
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const current = lines[i];
    if (!current.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(current);
    if (fence) {
      const code = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s{0,3}${fence[1]}\\s*$`).test(lines[i])) code.push(lines[i++]);
      i++;
      blocks.push(`<pre><code>${escape(code.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = HEADING.exec(current);
    if (heading) {
      blocks.push(`<p class="md-heading">${line(heading[2])}</p>`);
      i++;
      continue;
    }
    if (RULE.test(current)) {
      blocks.push('<hr>');
      i++;
      continue;
    }
    if (MARKER.test(current)) {
      const [html, next] = list(lines, i, MARKER.exec(current)?.[1].length ?? 0);
      blocks.push(html);
      i = next;
      continue;
    }
    if (QUOTE.test(current)) {
      const body = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push(`<blockquote>${markdown(body.join('\n'))}</blockquote>`);
      continue;
    }
    const paragraph = [];
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) paragraph.push(lines[i++].trim());
    blocks.push(`<p>${line(paragraph.join(' '))}</p>`);
  }
  return blocks.join('');
}
