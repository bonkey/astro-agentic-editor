import { defineToolbarApp } from 'astro/toolbar';
import { domToCanvas } from 'modern-screenshot';

type Quote = { text: string; context: string; heading: string; source: string };
type Screenshot = { data: string; mimeType: string; label: string };
type CommentState = {
  id: number;
  comment: string;
  path: string;
  quote: string;
  status: 'queued' | 'working' | 'done' | 'failed' | 'cancelled';
  activity: string;
  reply: string;
  files: string[];
};
type PanelState = {
  session: 'off' | 'starting' | 'ready';
  comments: CommentState[];
  permission: { id: number; title: string; options: { optionId: string; name: string; kind: string }[] } | null;
};
type Draft = { comment: string; quote: Quote | null };

const HIGHLIGHT = 'claude-comment-quote';
const OPEN_KEY = 'claude-comments:open';
const READ_KEY = 'claude-comments:read';
const SHOW_FINISHED_KEY = 'claude-comments:show-finished';
const SCREENSHOT_KEY = 'claude-comments:screenshot';
const draftKey = () => `claude-comments:draft:${location.pathname}`;
/** Whole-page screenshots stop after this many viewport-height slices. */
const MAX_SLICES = 4;
/** The longest image edge that Claude reads without downscaling. */
const MAX_EDGE = 2576;
const BLOCKS = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, figcaption, td, th, pre, dd, dt';

const escape = (text: string) =>
  text.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
const squash = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();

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
function sectionInView(): string {
  const headings = [...document.querySelectorAll('h1, h2, h3, h4')];
  const above = headings.filter(h => h.getBoundingClientRect().top < window.innerHeight * 0.3);
  return squash((above.at(-1) ?? headings[0])?.textContent);
}

/** The template that rendered `element`, from the attributes `astro dev` adds. */
function sourceOf(element: Element | null): string {
  const annotated = element?.closest('[data-astro-source-file]');
  if (!annotated) return '';
  const root = (window as unknown as { __astro_dev_toolbar__?: { root: string } }).__astro_dev_toolbar__?.root ?? '';
  const file = annotated.getAttribute('data-astro-source-file') ?? '';
  const loc = annotated.getAttribute('data-astro-source-loc');
  return `${root && file.startsWith(root) ? file.slice(root.length).replace(/^\//, '') : file}${loc ? `:${loc}` : ''}`;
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

const isFinished = (c: CommentState) => c.status !== 'queued' && c.status !== 'working';

/** Ids of the finished comments that were in the list when the panel last closed. */
function readIds(): Set<number> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(READ_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}

const STYLE = `
  :host astro-dev-toolbar-window { width: min(460px, calc(100vw - 32px)); max-height: min(640px, calc(100vh - 100px)); padding: 16px; gap: 10px; }
  /* The boxes below set their own display, which would otherwise override the hidden attribute. */
  [hidden] { display: none !important; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  h2 { margin: 0; font-size: 15px; color: #fff; }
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
  button.x { background: none; border: none; color: #9a9ca5; padding: 0 2px; font-size: 14px; line-height: 1; }
  select { font: inherit; font-size: 12px; border-radius: 6px; border: 1px solid #343841; background: #232630; color: #fff; padding: 3px 4px; }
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
  .done .badge { background: #15803d; }
  .failed .badge { background: #b91c1c; }
  .quoted { color: #9a9ca5; font-style: italic; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .activity { color: #c4b5fd; font-size: 12px; }
  .reply { color: #e5e7eb; }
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
    let state: PanelState = { session: 'off', comments: [], permission: null };
    const seen = new Map<number, CommentState['status']>();
    const read = readIds();
    let showFinished = sessionStorage.getItem(SHOW_FINISHED_KEY) === '1';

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
    const placement = (window as unknown as { __astro_dev_toolbar__?: { placement?: string } }).__astro_dev_toolbar__?.placement;
    if (placement) win.setAttribute('placement', placement);
    app.onToolbarPlacementUpdated(({ placement }) => win.setAttribute('placement', placement));
    win.innerHTML = `
      <header><h2>Comment to Claude</h2><span class="session"></span></header>
      <div class="permission" hidden></div>
      <div class="quote" hidden><p></p><button class="x" title="Comment on the whole page instead">×</button></div>
      <p class="scope"></p>
      <textarea placeholder="Select text on the page to comment on it, or write about the whole page."></textarea>
      <div class="row"><span><select class="screenshot" title="Screenshot to attach"><option value="none">No screenshot</option><option value="viewport">Visible area</option><option value="page">Whole page</option></select> cmd-return to send</span><span><button class="link show-finished"></button> <button class="primary send">Send</button></span></div>
      <ol></ol>`;
    const style = document.createElement('style');
    style.textContent = STYLE;
    canvas.append(style, win);

    const $ = <T extends Element>(selector: string) => win.querySelector(selector) as T;
    const textarea = $<HTMLTextAreaElement>('textarea');
    const quoteBox = $<HTMLDivElement>('.quote');
    const scope = $<HTMLParagraphElement>('.scope');
    const list = $<HTMLOListElement>('ol');
    const sessionLine = $<HTMLSpanElement>('.session');
    const permissionBox = $<HTMLDivElement>('.permission');
    const showFinishedButton = $<HTMLButtonElement>('.show-finished');
    const sendButton = $<HTMLButtonElement>('.send');
    const screenshotMode = $<HTMLSelectElement>('select.screenshot');
    textarea.value = draft.comment;
    // The choice lasts for the browser tab; until the reviewer makes one, the integration's option sets it.
    screenshotMode.value = sessionStorage.getItem(SCREENSHOT_KEY) ?? 'none';

    const saveDraft = () => {
      if (textarea.value || quote) sessionStorage.setItem(draftKey(), JSON.stringify({ comment: textarea.value, quote }));
      else sessionStorage.removeItem(draftKey());
    };

    const renderQuote = () => {
      quoteBox.hidden = !quote;
      quoteBox.querySelector('p')!.textContent = quote?.text ?? '';
      const section = quote?.heading ?? sectionInView();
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

    const renderState = () => {
      sessionLine.textContent = {
        off: 'Claude starts with the first comment',
        starting: 'Starting Claude…',
        ready: 'Claude session ready',
      }[state.session];

      const permission = state.permission;
      permissionBox.hidden = !permission;
      permissionBox.innerHTML = permission
        ? `<span>Claude asks to: <strong>${escape(permission.title)}</strong></span><div>${permission.options
            .map(o => `<button data-option="${escape(o.optionId)}" class="${o.kind.startsWith('allow') ? 'primary' : ''}">${escape(o.name)}</button>`)
            .join('')}</div>`
        : '';

      showFinishedButton.textContent = showFinished ? 'Hide finished' : 'Show finished';
      list.innerHTML = state.comments
        .filter(c => showFinished || !isFinished(c) || !read.has(c.id))
        .reverse()
        .map(c => `
          <li class="${c.status}">
            <div class="meta"><span class="badge">${c.status}</span><span class="path">${escape(c.path)}</span>${
              c.status === 'queued' || c.status === 'working' ? `<button class="link" data-cancel="${c.id}">Cancel</button>` : ''
            }</div>
            ${c.quote ? `<p class="quoted">“${escape(c.quote)}”</p>` : ''}
            <p>${escape(c.comment)}</p>
            ${c.status === 'working' && c.activity ? `<p class="activity">${escape(c.activity)}</p>` : ''}
            ${c.reply ? `<p class="reply">${escape(c.reply.trim())}</p>` : ''}
            ${c.files.length ? `<p class="files">${c.files.map(escape).join('<br>')}</p>` : ''}
          </li>`)
        .join('');
    };

    const send = async () => {
      const comment = textarea.value.trim();
      if (!comment || capturing) return;
      // Selecting text during the capture must not change the comment being sent.
      const sentQuote = quote;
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
      server.send('claude-comments:add', {
        comment,
        quote: sentQuote,
        page: { path: location.pathname, title: document.title, section: sectionInView() },
        screenshots,
      });
      textarea.value = '';
      dropQuote();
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
    showFinishedButton.addEventListener('click', () => {
      showFinished = !showFinished;
      if (showFinished) sessionStorage.setItem(SHOW_FINISHED_KEY, '1');
      else sessionStorage.removeItem(SHOW_FINISHED_KEY);
      renderState();
    });
    $<HTMLButtonElement>('.x').addEventListener('click', dropQuote);
    permissionBox.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button[data-option]');
      if (button && state.permission) server.send('claude-comments:permission', { id: state.permission.id, optionId: button.dataset.option });
    });
    list.addEventListener('click', event => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button[data-cancel]');
      if (button) server.send('claude-comments:cancel', { id: Number(button.dataset.cancel) });
    });

    // While the panel is open, selecting text on the page replaces the quote.
    document.addEventListener('selectionchange', () => {
      if (open) setQuoteFromSelection();
    });

    app.onToggled(({ state: isOpen }) => {
      open = isOpen;
      if (isOpen) {
        sessionStorage.setItem(OPEN_KEY, '1');
        app.toggleNotification({ state: false });
        // Opening the panel quotes the current selection; with none, the comment is about the whole page.
        if (!restoring && !setQuoteFromSelection()) dropQuote();
        restoring = false;
        renderQuote();
        textarea.focus();
      } else {
        sessionStorage.removeItem(OPEN_KEY);
        highlight(null);
        // Closing marks the finished comments as read. A reload does not close the panel,
        // so a reply that arrives around Claude's edit stays in the list.
        for (const c of state.comments) if (isFinished(c)) read.add(c.id);
        sessionStorage.setItem(READ_KEY, JSON.stringify([...read]));
        renderState();
      }
    });

    server.on<{ screenshot: string }>('claude-comments:config', ({ screenshot }) => {
      if (sessionStorage.getItem(SCREENSHOT_KEY)) return;
      screenshotMode.value = screenshot;
      // An unknown value selects no option.
      if (!screenshotMode.value) screenshotMode.value = 'none';
    });
    server.on<PanelState>('claude-comments:state', next => {
      for (const c of next.comments) {
        const before = seen.get(c.id);
        if (!open && before && before !== c.status && (c.status === 'done' || c.status === 'failed')) {
          app.toggleNotification({ state: true, level: c.status === 'failed' ? 'error' : 'info' });
        }
        seen.set(c.id, c.status);
      }
      if (!open && next.permission && !state.permission) app.toggleNotification({ state: true, level: 'warning' });
      // A restarted dev server numbers its comments from 1 again, so a read id must still name a finished comment.
      for (const id of read) if (!next.comments.some(c => c.id === id && isFinished(c))) read.delete(id);
      sessionStorage.setItem(READ_KEY, JSON.stringify([...read]));
      state = next;
      renderState();
    });
    server.send('claude-comments:hello', {});

    renderQuote();
    renderState();
    // An edit reloads the page; reopen the panel when it was open before the reload, keeping the draft.
    if (sessionStorage.getItem(OPEN_KEY)) {
      restoring = true;
      setTimeout(() => app.toggleState({ state: true }));
    }
  },
});
