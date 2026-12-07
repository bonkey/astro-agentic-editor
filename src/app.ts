import { defineToolbarApp } from 'astro/toolbar';
import { domToCanvas } from 'modern-screenshot';
import { markdown } from './markdown.js';
import { clampPosition, dockSide, isFinished, noteShown, opensPanel, readOnClose, sentIds, toolbarPlacement } from './panel.js';

type Quote = { text: string; context: string; heading: string; source: string };
type Screenshot = { data: string; mimeType: string; label: string };
type CommentState = {
  id: number;
  comment: string;
  path: string;
  quote: string;
  status: 'queued' | 'working' | 'awaiting' | 'done' | 'failed' | 'cancelled';
  activity: string;
  reply: string;
  files: string[];
};
type AgentId = 'claude' | 'opencode';
type ConfigOption = { id: string; name: string; category: string; value: string; options: { value: string; name: string }[] };
type ConfigChoice = { configId: string; value: string };
type PanelState = {
  agent: AgentId;
  session: 'off' | 'starting' | 'ready';
  options: ConfigOption[];
  configError: string;
  comments: CommentState[];
  permission: { id: number; title: string; options: { optionId: string; name: string; kind: string }[] } | null;
};
/** A comment that this tab sent, with the highest comment id the tab knew when it sent it. */
type Sent = { comment: string; path: string; after: number };
type Draft = { comment: string; quote: Quote | null };
/** Docked to a side of the window, at a position the reviewer dragged it to, or, when null, at the toolbar's placement. */
type Layout = { dock: 'left' | 'right' } | { left: number; top: number } | null;

const HIGHLIGHT = 'agentic-editor-quote';
const OPEN_KEY = 'agentic-editor:open';
const READ_KEY = 'agentic-editor:read';
const SHOW_FINISHED_KEY = 'agentic-editor:show-finished';
const SCREENSHOT_KEY = 'agentic-editor:screenshot';
const AGENT_KEY = 'agentic-editor:agent';
const configKey = (agent: AgentId) => `agentic-editor:config:${agent}`;
const LAYOUT_KEY = 'agentic-editor:layout';
const SENT_KEY = 'agentic-editor:sent';
const draftKey = () => `agentic-editor:draft:${location.pathname}`;
/** Whole-page screenshots stop after this many viewport-height slices. */
const MAX_SLICES = 4;
/** The longest image edge that Claude reads without downscaling. */
const MAX_EDGE = 2576;
const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, figcaption, td, th, pre, dd, dt';

const escape = (text: string) =>
  text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
const squash = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

type Source = { file: string; location: string };
/** The dev source annotation of each element, captured before Astro's audit app removes it from the DOM. */
const sources = new WeakMap<Element, Source>();

/** Remembers the source annotation that `astro dev` adds to an element. */
function rememberSource(element: Element) {
  const file = element.getAttribute('data-astro-source-file');
  if (!file) return;
  const location = element.getAttribute('data-astro-source-loc') ?? '';
  const current = sources.get(element);
  if (current?.file === file && current.location === location) return;
  sources.set(element, { file, location });
}

/** Remembers the source annotations under `root`. */
function rememberSources(root: ParentNode) {
  if (root instanceof Element) rememberSource(root);
  for (const element of root.querySelectorAll('[data-astro-source-file]')) rememberSource(element);
}

rememberSources(document);
// The toolbar app loads before Astro's audit app runs; its listeners go first so a client-side navigation is captured
// before the audit app removes the new page's annotations.
for (const event of ['astro:after-swap', 'astro:page-load']) document.addEventListener(event, () => rememberSources(document));
if (document.documentElement) {
  new MutationObserver(records => {
    for (const record of records) {
      if (record.target instanceof Element) rememberSource(record.target);
      for (const node of record.addedNodes) if (node instanceof Element) rememberSources(node);
    }
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-astro-source-file', 'data-astro-source-loc'],
  });
}

function elementOf(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}

/** The last heading that starts before `node`, or the heading that contains it. */
function headingBefore(node: Node): string {
  let found = '';
  for (const heading of document.querySelectorAll('h1, h2, h3, h4')) {
    if (heading.contains(node) || heading.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) found = squash(heading.textContent);
  }
  return found;
}

/** The last heading above the upper part of the viewport, else the first one below it. */
function sectionInView(): { text: string; element: Element | null } {
  const headings = [...document.querySelectorAll('h1, h2, h3, h4')];
  const above = headings.filter(h => h.getBoundingClientRect().top < window.innerHeight * 0.3);
  const element = above.at(-1) ?? headings[0] ?? null;
  return { text: squash(element?.textContent), element };
}

/** The page's headings in document order, without the navigation, asides and footers around the content. */
function pageOutline(): { level: number; text: string }[] {
  const outline: { level: number; text: string }[] = [];
  const title = squash(document.title);
  for (const heading of document.querySelectorAll<HTMLElement>('h1, h2, h3, h4')) {
    if (heading.closest('nav, aside, header, footer, [hidden], [aria-hidden="true"]')) continue;
    if (!heading.getClientRects().length) continue;
    const text = squash(heading.textContent).slice(0, 160);
    if (!text) continue;
    const level = Number(heading.tagName.slice(1));
    if (level === 1 && title.includes(text)) continue;
    outline.push({ level, text });
    if (outline.length === 40) break;
  }
  return outline;
}

/** The template that rendered `element`, from the attributes `astro dev` adds. */
function sourceOf(element: Element | null): string {
  const root = ((window as unknown as { __astro_dev_toolbar__?: { root?: string } }).__astro_dev_toolbar__?.root ?? '').replace(/\\/g, '/');
  const project = root ? (root.endsWith('/') ? root : `${root}/`) : '';
  for (let node = element; node; node = node.parentElement) {
    rememberSource(node);
    const source = sources.get(node);
    if (!source) continue;
    const file = source.file.replace(/\\/g, '/');
    const path = project && file.startsWith(project) ? file.slice(project.length) : file;
    return `${path}${source.location ? `:${source.location}` : ''}`;
  }
  return '';
}

function quoteOf(range: Range): Quote | null {
  const text = range.toString().trim();
  if (!text) return null;
  const start = elementOf(range.startContainer);
  const block = start?.closest(BLOCKS) ?? start;
  return {
    text,
    context: squash(block?.textContent).slice(0, 800),
    heading: headingBefore(range.startContainer),
    source: sourceOf(start),
  };
}

const opaque = (color: string) => color !== 'transparent' && !/[,/]\s*0\)$/.test(color);

/** A region of `source` as a JPEG, scaled down when its long edge is over `MAX_EDGE`. */
function encode(source: HTMLCanvasElement, y: number, width: number, height: number, background: string) {
  const scale = Math.min(1, MAX_EDGE / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext('2d')!;
  // The page background paints the whole browser window but only the root element's box in the capture.
  context.fillStyle = background;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, y, width, height, 0, 0, canvas.width, canvas.height);
  // The browser falls back to PNG for a type it cannot encode, so the type comes from the data URL.
  const [, mimeType = '', data = ''] = /^data:([^;,]+);base64,(.*)$/.exec(canvas.toDataURL('image/jpeg', 0.85)) ?? [];
  return { mimeType, data };
}

/** The visible area, or the whole page in viewport-height slices, at CSS pixel scale and without the dev toolbar. */
async function capture(mode: 'viewport' | 'page', quoted: Range | null): Promise<Screenshot[]> {
  const root = document.documentElement;
  const width = root.clientWidth;
  const view = window.innerHeight;
  const page = root.scrollHeight;
  const [left, top] = mode === 'viewport' ? [window.scrollX, window.scrollY] : [0, 0];
  const height = mode === 'viewport' ? view : Math.min(page, view * MAX_SLICES);
  const background = [root, document.body].map(e => getComputedStyle(e).backgroundColor).find(opaque) ?? '#fff';
  const canvas = await domToCanvas(root, {
    width,
    height,
    scale: 1,
    // Moving the page up by the scroll offset puts the area in view at the top. Fixed elements keep their place.
    style: { position: 'relative', left: `${-left}px`, top: `${-top}px` },
    filter: node => !(node instanceof Element && node.localName.startsWith('astro-dev-toolbar')),
  });
  if (quoted) {
    const context = canvas.getContext('2d')!;
    context.strokeStyle = '#facc15';
    context.lineWidth = 3;
    for (const r of quoted.getClientRects()) {
      context.strokeRect(r.left + window.scrollX - left - 2, r.top + window.scrollY - top - 2, r.width + 4, r.height + 4);
    }
  }
  if (mode === 'viewport') {
    return [{ ...encode(canvas, 0, width, view, background), label: `Visible area, ${width}×${view} CSS px, scrolled to y=${Math.round(top)} of ${page} px` }];
  }
  const count = Math.ceil(height / view);
  return Array.from({ length: count }, (_, i) => {
    const y = i * view;
    const sliceHeight = Math.min(view, height - y);
    const cut = i === count - 1 && page > height ? `; the page continues to ${page} px and was cut here` : '';
    return { ...encode(canvas, y, width, sliceHeight, background), label: `Whole page, slice ${i + 1} of ${count}: y=${y} to ${y + sliceHeight} of ${page} px${cut}` };
  });
}

function readDraft(): Draft {
  try {
    return { comment: '', quote: null, ...JSON.parse(sessionStorage.getItem(draftKey()) ?? '{}') };
  } catch {
    return { comment: '', quote: null };
  }
}

/** Ids of the finished comments that the reviewer has read, in any tab of the site. */
function readIds(): Set<number> {
  try {
    return new Set(JSON.parse(localStorage.getItem(READ_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}

/** The comments that this browser tab sent. They survive a reload of the tab and stay out of other tabs. */
function readSent(): Sent[] {
  try {
    return JSON.parse(sessionStorage.getItem(SENT_KEY) ?? '[]');
  } catch {
    return [];
  }
}

/** The ACP agent the reviewer last chose, shared by every tab of the site. */
function readAgent(): AgentId {
  return localStorage.getItem(AGENT_KEY) === 'opencode' ? 'opencode' : 'claude';
}

/** Model and reasoning choices kept for each agent, so switching agents keeps both sets. */
function readConfig(agent: AgentId): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(configKey(agent)) ?? '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** Saved choices sent to the server on hello and with each comment. */
function configChoices(agent: AgentId): ConfigChoice[] {
  return Object.entries(readConfig(agent))
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([configId, value]) => ({ configId, value }));
}

function readLayout(): Layout {
  try {
    const value = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? 'null');
    if (value?.dock === 'left' || value?.dock === 'right') return { dock: value.dock };
    if (Number.isFinite(value?.left) && Number.isFinite(value?.top)) return { left: value.left, top: value.top };
    return null;
  } catch {
    return null;
  }
}

const STYLE = `
  :host astro-dev-toolbar-window { width: min(460px, calc(100vw - 32px)); max-height: min(640px, calc(100vh - 100px)); padding: 16px; gap: 10px; }
  /* A moved or docked panel replaces each offset and the transform of the toolbar's placement. */
  :host astro-dev-toolbar-window[data-free] { left: var(--left); top: var(--top); right: auto; bottom: auto; transform: none; }
  :host astro-dev-toolbar-window[data-dock] { top: 0; bottom: 0; width: min(460px, 100vw); max-height: none; border-radius: 0; transform: none; }
  :host astro-dev-toolbar-window[data-dock="left"] { left: 0; right: auto; }
  :host astro-dev-toolbar-window[data-dock="right"] { left: auto; right: 0; }
  /* The toolbar stays above a docked panel, so the panel's content ends above it when they share a side. */
  :host astro-dev-toolbar-window[data-dock="left"]:not([placement="bottom-right"]),
  :host astro-dev-toolbar-window[data-dock="right"]:not([placement="bottom-left"]) { padding-bottom: 72px; }
  .dock-preview { position: fixed; top: 0; bottom: 0; width: min(460px, 100vw); box-sizing: border-box; border: 2px dashed #8a63d2; background: rgba(138, 99, 210, .15); z-index: 1000000000; pointer-events: none; }
  .dock-preview[data-side="left"] { left: 0; }
  .dock-preview[data-side="right"] { right: 0; }
  /* The boxes below set their own display, which would otherwise override the hidden attribute. */
  [hidden] { display: none !important; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; cursor: move; user-select: none; touch-action: none; }
  h2 { margin: 0; font-size: 15px; color: #fff; flex: none; }
  /* The session line and the close button sit at the right, and wrap there when the header leaves no room. */
  header > span { text-align: right; }
  .session { font-size: 12px; color: #9a9ca5; }
  .quote { display: flex; gap: 8px; align-items: flex-start; border-left: 3px solid #facc15; padding: 4px 8px; background: #1b1e24; border-radius: 4px; font-size: 13px; }
  .quote p { margin: 0; flex: 1; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .scope { font-size: 12px; color: #9a9ca5; margin: 0; }
  textarea { box-sizing: border-box; width: 100%; min-height: 72px; resize: vertical; background: #0d0f13; color: #fff; border: 1px solid #343841; border-radius: 6px; padding: 8px; font: 13px/1.45 ui-sans-serif, system-ui, sans-serif; }
  textarea:focus { outline: 2px solid #8a63d2; border-color: transparent; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; color: #9a9ca5; }
  button { font: inherit; font-size: 12px; cursor: pointer; border-radius: 6px; border: 1px solid #343841; background: #232630; color: #fff; padding: 4px 10px; }
  button.primary { background: #8a63d2; border-color: #8a63d2; }
  button.link { background: none; border: none; color: #9a9ca5; padding: 0; text-decoration: underline; }
  button:disabled { opacity: .5; cursor: default; }
  button.x, button.close { background: none; border: none; color: #9a9ca5; padding: 0 2px; font-size: 14px; line-height: 1; }
  select { font: inherit; font-size: 12px; border-radius: 6px; border: 1px solid #343841; background: #232630; color: #fff; padding: 3px 4px; }
  .settings { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 10px; font-size: 12px; }
  .settings label { display: inline-flex; align-items: center; gap: 4px; }
  select.model { max-width: 190px; }
  select.effort { max-width: 92px; }
  .config-error { margin: 0; color: #fca5a5; font-size: 11px; }
  .screenshot { margin-right: 6px; }
  .permission { border: 1px solid #facc15; border-radius: 6px; padding: 8px; font-size: 13px; display: grid; gap: 6px; }
  .permission div { display: flex; gap: 6px; flex-wrap: wrap; }
  ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; overflow-y: auto; min-height: 0; }
  li { border: 1px solid #343841; border-radius: 6px; padding: 8px; font-size: 13px; display: grid; gap: 4px; }
  li p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .meta { display: flex; gap: 8px; align-items: center; font-size: 11px; color: #9a9ca5; }
  .meta .path { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge { border-radius: 4px; padding: 1px 6px; font-weight: 600; text-transform: uppercase; letter-spacing: .03em; background: #343841; color: #fff; }
  .working .badge { background: #8a63d2; }
  .awaiting .badge { background: #b45309; }
  .done .badge { background: #15803d; }
  .failed .badge { background: #b91c1c; }
  .quoted { color: #9a9ca5; font-style: italic; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .activity { color: #c4b5fd; font-size: 12px; }
  .reply { color: #e5e7eb; margin: 0; }
  /* The reply is Markdown, so its blocks reset the list and paragraph styles that the panel sets for the comment card. */
  .reply > :last-child { margin-bottom: 0; }
  .reply p, .reply ul, .reply ol, .reply pre, .reply blockquote { margin: 0 0 6px; }
  .reply p { white-space: normal; }
  .reply .md-heading { font-weight: 600; color: #fff; }
  .reply ul, .reply ol { display: block; padding-left: 18px; }
  .reply ul { list-style: disc; }
  .reply ol { list-style: decimal; }
  .reply li { display: list-item; border: none; padding: 0; }
  .reply code { font: 11.5px ui-monospace, monospace; background: #0d0f13; border: 1px solid #343841; border-radius: 4px; padding: 0 3px; }
  .reply pre { background: #0d0f13; border: 1px solid #343841; border-radius: 6px; padding: 6px 8px; overflow-x: auto; }
  .reply pre code { border: none; padding: 0; background: none; }
  .reply blockquote { border-left: 3px solid #343841; padding-left: 8px; color: #9a9ca5; }
  .reply a { color: #c4b5fd; }
  .reply hr { border: none; border-top: 1px solid #343841; margin: 8px 0; }
  .files { font: 11px ui-monospace, monospace; color: #86efac; }
`;

export default defineToolbarApp({
  init(canvas, app, server) {
    const toolbar = document.querySelector('astro-dev-toolbar');
    const draft = readDraft();
    let quote: Quote | null = draft.quote;
    let open = false;
    let restoring = false;
    let capturing = false;
    let quotedRange: Range | null = null;
    let state: PanelState = { agent: readAgent(), session: 'off', options: [], configError: '', comments: [], permission: null };
    const seen = new Map<number, CommentState['status']>();
    let read = readIds();
    const sent = readSent();
    let showFinished = sessionStorage.getItem(SHOW_FINISHED_KEY) === '1';
    let layout = readLayout();
    /** When each finished comment was first on screen in the open panel. */
    const shownAt = new Map<number, number>();
    /** When Send closed the panel, until the close is handled. */
    let sentAt: number | null = null;

    // The quoted range stays marked on the page while the textarea has focus.
    const pageStyle = document.createElement('style');
    pageStyle.textContent = `::highlight(${HIGHLIGHT}) { background-color: rgba(250, 204, 21, .45); color: inherit; }`;
    document.head.append(pageStyle);
    const highlight = (range: Range | null) => {
      quotedRange = range;
      if (!('highlights' in CSS)) return;
      if (range) CSS.highlights.set(HIGHLIGHT, new Highlight(range));
      else CSS.highlights.delete(HIGHLIGHT);
    };

    const win = document.createElement('astro-dev-toolbar-window');
    // The toolbar's settings in localStorage hold the reviewer's choice of placement. Astro announces a change to every app.
    const configured = (window as unknown as { __astro_dev_toolbar__?: { placement?: string } }).__astro_dev_toolbar__?.placement;
    win.setAttribute('placement', toolbarPlacement(localStorage.getItem('astro:dev-toolbar:settings'), configured));
    app.onToolbarPlacementUpdated(({ placement }) => win.setAttribute('placement', placement));
    win.innerHTML = `
      <header><h2 class="title"></h2><span><span class="session"></span>&nbsp;<button class="link restart" title="Start a new session without the earlier comments">Restart</button>&nbsp;<button class="close" title="Close" aria-label="Close">×</button></span></header>
      <div class="permission" hidden></div>
      <div class="quote" hidden><p></p><button class="x" title="Comment on the whole page instead">×</button></div>
      <p class="scope"></p>
      <textarea placeholder="Select text on the page to comment on it, or write about the whole page."></textarea>
      <div class="settings">
        <label>Agent <select class="agent" title="ACP agent"><option value="claude">Claude</option><option value="opencode">OpenCode</option></select></label>
        <label>Model <select class="model" title="Model for the next comment"></select></label>
        <label>Reasoning <select class="effort" title="Reasoning level"></select></label>
      </div>
      <p class="config-error" hidden></p>
      <div class="row"><span><select class="screenshot" title="Screenshot to attach"><option value="none">No screenshot</option><option value="viewport">Visible area</option><option value="page">Whole page</option></select> cmd-return to send</span><span><button class="link show-finished"></button> <button class="primary send">Send</button></span></div>
      <ol></ol>`;
    const style = document.createElement('style');
    style.textContent = STYLE;
    // Shows where the panel docks while it is dragged to an edge of the window.
    const preview = document.createElement('div');
    preview.className = 'dock-preview';
    preview.hidden = true;
    canvas.append(style, win, preview);

    const $ = <T extends Element>(selector: string) => win.querySelector(selector) as T;
    const textarea = $<HTMLTextAreaElement>('textarea');
    const quoteBox = $<HTMLDivElement>('.quote');
    const scope = $<HTMLParagraphElement>('.scope');
    const list = $<HTMLOListElement>('ol');
    const sessionLine = $<HTMLSpanElement>('.session');
    const permissionBox = $<HTMLDivElement>('.permission');
    const showFinishedButton = $<HTMLButtonElement>('.show-finished');
    const sendButton = $<HTMLButtonElement>('.send');
    const restartButton = $<HTMLButtonElement>('.restart');
    const screenshotMode = $<HTMLSelectElement>('select.screenshot');
    const title = $<HTMLHeadingElement>('h2.title');
    const agentMode = $<HTMLSelectElement>('select.agent');
    const modelMode = $<HTMLSelectElement>('select.model');
    const effortMode = $<HTMLSelectElement>('select.effort');
    const configError = $<HTMLParagraphElement>('.config-error');
    const header = $<HTMLElement>('header');
    textarea.value = draft.comment;
    // The choice lasts for the browser tab; until the reviewer makes one, the integration's option sets it.
    screenshotMode.value = sessionStorage.getItem(SCREENSHOT_KEY) ?? 'none';

    const docked = () => !!layout && 'dock' in layout;
    const applyLayout = () => {
      win.toggleAttribute('data-free', !!layout && 'left' in layout);
      if (layout && 'dock' in layout) win.dataset.dock = layout.dock;
      else delete win.dataset.dock;
      if (!layout || !('left' in layout)) return;
      // A closed panel measures 0 × 0, so the resize observer places it again when it opens.
      const { left, top } = clampPosition(layout, { width: win.offsetWidth, height: win.offsetHeight }, { width: innerWidth, height: innerHeight });
      win.style.setProperty('--left', `${left}px`);
      win.style.setProperty('--top', `${top}px`);
    };
    applyLayout();
    // The panel's size changes when it opens and as comments come and go.
    new ResizeObserver(applyLayout).observe(win);
    window.addEventListener('resize', applyLayout);

    // The header moves the panel. Dropping it with the pointer at the left or right edge of the window docks it there.
    let drag: { pointerId: number; x: number; y: number; dx: number; dy: number; moved: boolean } | null = null;
    header.addEventListener('pointerdown', event => {
      if (event.button !== 0 || (event.target as Element).closest('button')) return;
      // Keeps the drag from selecting page text, which would replace the quote.
      event.preventDefault();
      const box = win.getBoundingClientRect();
      drag = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, dx: event.clientX - box.left, dy: event.clientY - box.top, moved: false };
      header.setPointerCapture(event.pointerId);
    });
    header.addEventListener('pointermove', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
      drag.moved = true;
      // A docked panel undocks as soon as it moves.
      layout = { left: event.clientX - drag.dx, top: event.clientY - drag.dy };
      applyLayout();
      const side = dockSide(event.clientX, innerWidth);
      preview.hidden = !side;
      if (side) preview.dataset.side = side;
    });
    const endDrag = (event: PointerEvent) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      const { moved } = drag;
      drag = null;
      preview.hidden = true;
      if (!moved) return;
      const side = event.type === 'pointerup' ? dockSide(event.clientX, innerWidth) : null;
      // A free panel keeps the position it shows, which is inside the window.
      const box = win.getBoundingClientRect();
      layout = side ? { dock: side } : { left: Math.round(box.left), top: Math.round(box.top) };
      applyLayout();
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
    };
    header.addEventListener('pointerup', endDrag);
    header.addEventListener('pointercancel', endDrag);

    const saveDraft = () => {
      if (textarea.value || quote) sessionStorage.setItem(draftKey(), JSON.stringify({ comment: textarea.value, quote }));
      else sessionStorage.removeItem(draftKey());
    };

    const renderQuote = () => {
      quoteBox.hidden = !quote;
      quoteBox.querySelector('p')!.textContent = quote?.text ?? '';
      const section = quote?.heading ?? sectionInView().text;
      scope.textContent = quote ? (section ? `In “${section}”` : '') : `Whole page${section ? ` · section in view: “${section}”` : ''}`;
    };

    const setQuoteFromSelection = () => {
      const selection = document.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return false;
      const range = selection.getRangeAt(0);
      if (toolbar?.contains(range.commonAncestorContainer)) return false;
      const next = quoteOf(range);
      if (!next) return false;
      quote = next;
      highlight(range.cloneRange());
      saveDraft();
      renderQuote();
      return true;
    };

    const dropQuote = () => {
      quote = null;
      highlight(null);
      saveDraft();
      renderQuote();
    };

    /** Marks a comment as read, which hides it. The saved ids come first: another tab may have added ids that this tab has not heard of yet. */
    const hideComment = (id: number) => {
      read = readIds();
      read.add(id);
      localStorage.setItem(READ_KEY, JSON.stringify([...read]));
      renderState();
    };

    /** The option lists last drawn in each menu, so a comment's state updates do not close an open menu. */
    const drawnOptions = new Map<HTMLSelectElement, string>();
    /** @param {HTMLSelectElement} select @param {ConfigOption | undefined} option @param {string} placeholder @param {boolean} force */
    const fillOptions = (select, option, placeholder, force) => {
      if (!option) {
        const signature = `none:${placeholder}`;
        if (drawnOptions.get(select) !== signature) {
          select.innerHTML = `<option value="">${placeholder}</option>`;
          select.disabled = true;
          drawnOptions.set(select, signature);
        }
        return;
      }
      select.disabled = false;
      const signature = `${option.id}|${option.value}|${option.options.map(o => `${o.value}\u0000${o.name}`).join('\u0001')}`;
      if (!force && drawnOptions.get(select) === signature) return;
      drawnOptions.set(select, signature);
      select.innerHTML = option.options.map(o => `<option value="${escape(o.value)}">${escape(o.name)}</option>`).join('');
      const saved = readConfig(state.agent)[option.id];
      select.value = saved && option.options.some(o => o.value === saved) ? saved : option.value;
    };

    /** @param {boolean} [force] */
    const renderConfig = (force = false) => {
      title.textContent = state.agent === 'claude' ? 'Comment to Claude' : 'Comment to OpenCode';
      agentMode.value = state.agent;
      agentMode.disabled = state.comments.some(c => c.status === 'working' || c.status === 'queued');
      const ready = state.session === 'ready';
      fillOptions(modelMode, state.options.find(o => o.id === 'model'), ready ? 'No models' : 'Models load when the panel opens', force);
      fillOptions(effortMode, state.options.find(o => o.category === 'thought_level'), ready ? 'No reasoning levels' : 'Reasoning levels load when the panel opens', force);
      configError.hidden = !state.configError;
      configError.textContent = state.configError;
    };

    /** @param {boolean} [force] */
    const renderState = (force = false) => {
      const name = state.agent === 'claude' ? 'Claude' : 'OpenCode';
      sessionLine.textContent = {
        off: `${name} starts when the panel opens`,
        starting: `Starting ${name}…`,
        ready: `${name} session ready`,
      }[state.session];
      restartButton.disabled = state.comments.some(c => c.status === 'working');
      renderConfig(force);

      const permission = state.permission;
      permissionBox.hidden = !permission;
      permissionBox.innerHTML = permission
        ? `<span>Claude asks to: <strong>${escape(permission.title)}</strong></span><div>${permission.options
            .map(o => `<button data-option="${escape(o.optionId)}" class="${o.kind.startsWith('allow') ? 'primary' : ''}">${escape(o.name)}</button>`)
            .join('')}</div>`
        : '';

      showFinishedButton.textContent = showFinished ? 'Hide finished' : 'Show finished';
      const listed = state.comments.filter(c => showFinished || !isFinished(c) || !read.has(c.id));
      if (open) noteShown(listed, shownAt, Date.now(), hideComment);
      list.innerHTML = listed
        .reverse()
        .map(c => {
          const badge = c.status === 'awaiting' ? 'awaiting response' : c.status;
          return `
          <li class="${c.status}">
            <div class="meta"><span class="badge">${badge}</span><span class="path">${escape(c.path)}</span>${
              c.status === 'queued' || c.status === 'working'
                ? `<button class="link" data-cancel="${c.id}">Cancel</button>`
                : c.status === 'failed'
                  ? `<button class="link" data-retry="${c.id}">Retry</button>`
                  : ''
            }</div>
            ${c.quote ? `<p class="quoted">“${escape(c.quote)}”</p>` : ''}
            <p>${escape(c.comment)}</p>
            ${c.status === 'working' && c.activity ? `<p class="activity">${escape(c.activity)}</p>` : ''}
            ${c.reply ? `<div class="reply">${markdown(c.reply.trim())}</div>` : ''}
            ${c.files.length ? `<p class="files">${c.files.map(escape).join('<br>')}</p>` : ''}
          </li>`;
        })
        .join('');
    };

    const send = async () => {
      const comment = textarea.value.trim();
      if (!comment || capturing) return;
      // Selecting text during the capture must not change the comment being sent.
      const sentQuote = quote;
      // A whole-page screenshot scrolls the page, so the context is read before the capture.
      const section = sectionInView();
      const sectionSource = sourceOf(section.element);
      const headings = pageOutline();
      const url = location.href;
      const mode = screenshotMode.value;
      let screenshots: Screenshot[] = [];
      if (mode === 'viewport' || mode === 'page') {
        capturing = textarea.readOnly = sendButton.disabled = true;
        sendButton.textContent = 'Capturing…';
        try {
          screenshots = await capture(mode, quotedRange);
        } catch (error) {
          scope.textContent = `The screenshot failed: ${error instanceof Error ? error.message : String(error)}. Choose “No screenshot” to send without one.`;
          return;
        } finally {
          capturing = textarea.readOnly = sendButton.disabled = false;
          sendButton.textContent = 'Send';
        }
      }
      sent.push({ comment, path: location.pathname, after: state.comments.at(-1)?.id ?? 0 });
      sessionStorage.setItem(SENT_KEY, JSON.stringify(sent));
      server.send('agentic-editor:add', {
        comment,
        quote: sentQuote,
        page: {
          path: location.pathname,
          title: document.title,
          section: section.text,
          sectionSource,
          url,
          headings,
        },
        screenshots,
        config: configChoices(state.agent),
      });
      textarea.value = '';
      dropQuote();
      // A floating panel gets out of the way until Claude needs the reviewer. It stays while a permission request waits.
      if (!docked() && !state.permission) {
        sentAt = Date.now();
        app.toggleState({ state: false });
      }
    };

    textarea.addEventListener('input', saveDraft);
    // The site's own keyboard shortcuts must not see typing in the panel.
    textarea.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void send();
      }
    });
    sendButton.addEventListener('click', () => void send());
    screenshotMode.addEventListener('change', () => sessionStorage.setItem(SCREENSHOT_KEY, screenshotMode.value));
    agentMode.addEventListener('change', () => {
      const agent: AgentId = agentMode.value === 'opencode' ? 'opencode' : 'claude';
      localStorage.setItem(AGENT_KEY, agent);
      server.send('agentic-editor:agent', { agent });
      server.send('agentic-editor:choices', { config: configChoices(agent) });
      server.send('agentic-editor:prepare', {});
    });
    /** @param {HTMLSelectElement} select @param {string} configId */
    const configChanged = (select, configId) => {
      const agent: AgentId = agentMode.value === 'opencode' ? 'opencode' : 'claude';
      const saved = readConfig(agent);
      saved[configId] = select.value;
      localStorage.setItem(configKey(agent), JSON.stringify(saved));
      server.send('agentic-editor:config-option', { configId, value: select.value });
    };
    modelMode.addEventListener('change', () => configChanged(modelMode, 'model'));
    effortMode.addEventListener('change', () => configChanged(effortMode, 'effort'));
    restartButton.addEventListener('click', () => server.send('agentic-editor:restart', {}));
    showFinishedButton.addEventListener('click', () => {
      showFinished = !showFinished;
      if (showFinished) sessionStorage.setItem(SHOW_FINISHED_KEY, '1');
      else sessionStorage.removeItem(SHOW_FINISHED_KEY);
      renderState();
    });
    // Closes the panel as the toolbar icon does. The toolbar ignores Escape while it is hidden, which it usually is after the panel opens by itself.
    $<HTMLButtonElement>('.close').addEventListener('click', () => app.toggleState({ state: false }));
    $<HTMLButtonElement>('.x').addEventListener('click', dropQuote);
    permissionBox.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button[data-option]');
      if (button && state.permission) server.send('agentic-editor:permission', { id: state.permission.id, optionId: button.dataset.option });
    });
    list.addEventListener('click', event => {
      const target = event.target as Element;
      const cancel = target.closest<HTMLButtonElement>('button[data-cancel]');
      if (cancel) return server.send('agentic-editor:cancel', { id: Number(cancel.dataset.cancel) });
      const retry = target.closest<HTMLButtonElement>('button[data-retry]');
      if (retry) server.send('agentic-editor:retry', { id: Number(retry.dataset.retry) });
    });

    // While the panel is open, selecting text on the page replaces the quote.
    document.addEventListener('selectionchange', () => {
      if (open) setQuoteFromSelection();
    });

    app.onToggled(({ state: isOpen }) => {
      open = isOpen;
      if (isOpen) {
        // Starting here fills the model and reasoning menus before the first comment.
        server.send('agentic-editor:prepare', {});
        sessionStorage.setItem(OPEN_KEY, '1');
        app.toggleNotification({ state: false });
        // Opening the panel quotes the current selection; with none, the comment is about the whole page.
        if (!restoring && !setQuoteFromSelection()) dropQuote();
        restoring = false;
        renderQuote();
        renderState();
        textarea.focus();
      } else {
        sessionStorage.removeItem(OPEN_KEY);
        highlight(null);
        // Closing marks the finished comments as read, except a reply that arrived too briefly before Send closed the panel.
        // A reload does not close the panel, so a reply that arrives around Claude's edit stays in the list.
        for (const id of readOnClose(state.comments, shownAt, sentAt)) read.add(id);
        localStorage.setItem(READ_KEY, JSON.stringify([...read]));
        sentAt = null;
        shownAt.clear();
        renderState();
      }
    });
    // Another tab of the site can mark comments as read.
    window.addEventListener('storage', event => {
      if (event.key !== READ_KEY) return;
      read = readIds();
      renderState();
    });

    server.on<{ screenshot: string }>('agentic-editor:config', ({ screenshot }) => {
      if (sessionStorage.getItem(SCREENSHOT_KEY)) return;
      screenshotMode.value = screenshot;
      // An unknown value selects no option.
      if (!screenshotMode.value) screenshotMode.value = 'none';
    });
    server.on<PanelState>('agentic-editor:state', next => {
      const readCount = read.size;
      for (const c of next.comments) {
        const before = seen.get(c.id);
        // The next comment starts, so the reply that waited for it has been answered.
        const answered = before === 'awaiting' && c.status === 'done';
        if (answered) read.add(c.id);
        if (!open && before && before !== c.status && !answered && (c.status === 'done' || c.status === 'awaiting' || c.status === 'failed')) {
          app.toggleNotification({ state: true, level: c.status === 'failed' ? 'error' : 'info' });
        }
        seen.set(c.id, c.status);
      }
      if (!open && next.permission && !state.permission) app.toggleNotification({ state: true, level: 'warning' });
      const previous = state;
      const force = !!next.configError && next.configError !== previous.configError;
      if (force) {
        // A choice the agent rejected is not reapplied to a later session.
        const configId = next.configError.split(':', 1)[0];
        const saved = readConfig(state.agent);
        if (configId === 'model' || configId === 'effort') delete saved[configId];
        localStorage.setItem(configKey(state.agent), JSON.stringify(saved));
      }
      // A restarted dev server numbers its comments from 1 again, so a read id must still name a finished comment.
      // The ids are saved when one arrives or goes, so this tab never writes its copy over ids that another tab has just added.
      for (const id of read) if (!next.comments.some(c => c.id === id && isFinished(c))) read.delete(id);
      if (read.size !== readCount) localStorage.setItem(READ_KEY, JSON.stringify([...read]));
      state = next;
      renderState(force);
      // The panel opens, keeping the draft, in the tab that sent the comment: when Claude waits for a permission answer
      // or the comment ends with no edit for the page to show.
      if (!open && opensPanel(previous, next, read, sentIds(sent, next.comments))) {
        restoring = true;
        app.toggleState({ state: true });
      }
    });
    server.send('agentic-editor:hello', { agent: state.agent, config: configChoices(state.agent) });

    renderQuote();
    renderState();
    // An edit reloads the page. A docked panel that was open opens again, keeping the draft.
    // A floating one opens again only when Claude needs the reviewer.
    if (sessionStorage.getItem(OPEN_KEY) && docked()) {
      restoring = true;
      setTimeout(() => app.toggleState({ state: true }));
    }
  },
});
