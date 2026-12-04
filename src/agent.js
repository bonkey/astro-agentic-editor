// @ts-check
import { execFileSync, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';

/**
 * @typedef {{ text: string, context: string, heading: string, source: string }} Quote
 * @typedef {{ path: string, title: string, section: string }} PageInfo
 * @typedef {{ data: string, mimeType: string, label: string }} Screenshot
 * @typedef {{ comment: string, page: PageInfo, quote: Quote | null, screenshots?: Screenshot[] }} NewComment
 * @typedef {'queued' | 'working' | 'done' | 'failed' | 'cancelled'} Status
 * @typedef {{ id: number, comment: string, path: string, quote: string, status: Status, activity: string, reply: string, files: string[], log: string[] }} CommentState
 * @typedef {{ id: number, title: string, options: { optionId: string, name: string, kind: string }[] }} PermissionState
 * @typedef {{ session: 'off' | 'starting' | 'ready', comments: CommentState[], permission: PermissionState | null }} PanelState
 */

const SYSTEM_PROMPT = `You run behind the comment panel of this site's dev server. Each prompt is one comment that the reviewer left on a page of the running site. Apply it to the source files in this repository, then stop.

- Quoted text is copied from the rendered page. The source can differ in markup, so search for its words. "Rendered inside" names the template that rendered the quote.
- A comment with no quote is about the page, or about the section it names.
- Screenshots, when attached, show the page as the reviewer saw it. A yellow outline marks the quoted text.
- If the comment asks a question or is unclear, answer it without editing.
- Edit files only. Do not commit, push, build, or start a server: the reviewer watches the dev server reload.
- You are a delegate of the comment panel, not an interactive session.
- End with one or two sentences: what you changed and in which file.`;

/** @param {NewComment} c */
function formatPrompt(c) {
  const lines = [`Page: ${c.page.path} (title: ${JSON.stringify(c.page.title)})`];
  if (c.quote) {
    lines.push('', 'Quoted text:', '"""', c.quote.text, '"""');
    if (c.quote.context && c.quote.context !== c.quote.text) lines.push('', 'In this passage:', '"""', c.quote.context, '"""');
    if (c.quote.heading) lines.push('', `Section: ${JSON.stringify(c.quote.heading)}`);
    if (c.quote.source) lines.push(`Rendered inside: ${c.quote.source}`);
  } else if (c.page.section) {
    lines.push(`Section in view: ${JSON.stringify(c.page.section)}`);
  }
  if (c.screenshots?.length) lines.push('', 'Screenshots, in order:', ...c.screenshots.map((s, i) => `${i + 1}. ${s.label}`));
  lines.push('', 'Comment:', '"""', c.comment, '"""');
  return lines.join('\n');
}

/** The image types Claude reads, and the largest base64 image that every Claude platform accepts (Amazon Bedrock's limit). */
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
const MAX_SCREENSHOTS = 4;

/**
 * The screenshots that Claude can take. An image the session cannot send would stay in its history and fail every later prompt.
 * @param {Screenshot[] | undefined} screenshots
 */
function validScreenshots(screenshots) {
  return (Array.isArray(screenshots) ? screenshots : [])
    .slice(0, MAX_SCREENSHOTS)
    .filter(s => IMAGE_TYPES.includes(s?.mimeType) && typeof s.data === 'string' && s.data.length > 0 && s.data.length <= MAX_IMAGE_BASE64)
    .map(s => ({ data: s.data, mimeType: s.mimeType, label: String(s.label ?? '') }));
}

/** The message of the ACP SDK's error for a plain error that the adapter threw. */
const BARE_ERROR = acp.RequestError.internalError().message;
/** The longest cause, in characters, that a failed comment shows after a bare error. */
const MAX_CAUSE = 200;

/**
 * The error of a failed comment. When the adapter throws a plain error, such as the Claude CLI exiting at the start,
 * the ACP SDK answers with a bare "Internal error" and puts the thrown message in `data.details`.
 * That cause follows the bare message, on one line and cut at `MAX_CAUSE` characters.
 * Any other error's message already says what went wrong.
 * @param {unknown} error
 */
function failureText(error) {
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof acp.RequestError && message === BARE_ERROR ? /** @type {{ details?: unknown } | null | undefined} */ (error.data)?.details : undefined;
  const cause = typeof details === 'string' ? details.replace(/\s+/g, ' ').trim() : '';
  if (!cause) return message;
  return `${message}: ${cause.length > MAX_CAUSE ? `${cause.slice(0, MAX_CAUSE - 1)}…` : cause}`;
}

function claudeExecutable() {
  if (process.env.CLAUDE_CODE_EXECUTABLE) return process.env.CLAUDE_CODE_EXECUTABLE;
  try {
    return execFileSync('which', ['claude'], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * One Claude Code session over ACP, started on the first comment and kept for the life of the dev server.
 * Comments run one at a time, in the order they arrive.
 */
export class CommentAgent {
  /** @type {CommentState[]} */
  comments = [];
  /** Open permission requests, oldest first; the panel shows the first. @type {(PermissionState & { resolve: (optionId: string | null) => void })[]} */
  permissions = [];
  /** @type {'off' | 'starting' | 'ready'} */
  sessionStatus = 'off';
  /** @type {import('node:child_process').ChildProcess | null} */
  child = null;
  /** @type {import('@agentclientprotocol/sdk').ClientConnection | null} */
  conn = null;
  /** @type {string | null} */
  sessionId = null;
  /** @type {CommentState | null} */
  current = null;
  /** Text after a tool call starts a new reply, so the panel shows Claude's last message. */
  replyClosed = false;
  /** @type {string[]} */
  stderrTail = [];
  /** @type {Map<string, string>} */
  toolKinds = new Map();
  /** @type {string | null | undefined} */
  messageId = null;
  /** The full prompt of each comment, kept out of the panel state. @type {Map<number, string>} */
  prompts = new Map();
  /** The screenshots of each comment that has not been sent yet, kept out of the panel state. @type {Map<number, Screenshot[]>} */
  images = new Map();
  nextId = 1;
  nextPermissionId = 1;

  /**
   * @param {{ root: string, adapter: string, instructions?: string, logger: import('astro').AstroIntegrationLogger, onChange: (state: PanelState) => void }} options
   */
  constructor({ root, adapter, instructions, logger, onChange }) {
    this.root = root;
    this.adapter = adapter;
    this.systemPrompt = instructions?.trim() ? `${SYSTEM_PROMPT}\n\n${instructions.trim()}` : SYSTEM_PROMPT;
    this.logger = logger;
    this.onChange = onChange;
  }

  /** @returns {PanelState} */
  state() {
    const first = this.permissions[0];
    const permission = first ? { id: first.id, title: first.title, options: first.options } : null;
    return { session: this.sessionStatus, comments: this.comments, permission };
  }

  emit() {
    this.onChange(this.state());
  }

  /** @param {NewComment} input */
  add(input) {
    const comment = input.comment?.trim();
    if (!comment) return;
    const id = this.nextId++;
    const screenshots = validScreenshots(input.screenshots);
    if (screenshots.length < (input.screenshots?.length ?? 0)) {
      this.logger.warn('Left out screenshots that were not JPEG, PNG or WebP, over 5 MB, or after the fourth');
    }
    if (screenshots.length) this.images.set(id, screenshots);
    this.prompts.set(id, formatPrompt({ ...input, comment, screenshots }));
    this.comments.push({
      id,
      comment,
      path: input.page.path,
      quote: input.quote?.text ?? '',
      status: 'queued',
      activity: '',
      reply: '',
      files: [],
      log: [],
    });
    this.emit();
    void this.pump();
  }

  /** @param {{ id: number, optionId: string | null }} answer */
  answerPermission({ id, optionId }) {
    this.permissions.find(p => p.id === id)?.resolve(optionId);
  }

  /** @param {{ id: number }} target */
  cancel({ id }) {
    const comment = this.comments.find(c => c.id === id);
    if (!comment) return;
    if (comment.status === 'queued') {
      comment.status = 'cancelled';
      this.images.delete(id);
      this.emit();
    } else if (comment === this.current && this.conn && this.sessionId) {
      for (const p of [...this.permissions]) p.resolve(null);
      void this.conn.agent.notify('session/cancel', { sessionId: this.sessionId });
    }
  }

  async pump() {
    if (this.current) return;
    const next = this.comments.find(c => c.status === 'queued');
    if (!next) return;
    this.current = next;
    next.status = 'working';
    next.activity = 'Starting Claude…';
    this.emit();
    // The comment runs once, so its screenshots are freed whether or not the prompt goes through.
    const images = this.images.get(next.id) ?? [];
    this.images.delete(next.id);
    try {
      const sessionId = await this.ensureSession();
      next.activity = '';
      this.replyClosed = false;
      this.emit();
      // Claude reads images best when they come before the text about them.
      /** @type {import('@agentclientprotocol/sdk').ContentBlock[]} */
      const prompt = [
        ...images.map(({ data, mimeType }) => ({ type: /** @type {const} */ ('image'), data, mimeType })),
        { type: 'text', text: this.prompts.get(next.id) ?? next.comment },
      ];
      const result = await /** @type {import('@agentclientprotocol/sdk').ClientConnection} */ (this.conn).agent.request('session/prompt', { sessionId, prompt });
      next.status = result.stopReason === 'cancelled' ? 'cancelled' : 'done';
    } catch (error) {
      next.status = 'failed';
      next.reply = failureText(error);
      // The adapter's last output, which the panel shows only with its details.
      next.log = this.stderrTail.slice(-5);
    }
    next.activity = '';
    this.current = null;
    this.emit();
    void this.pump();
  }

  /** @returns {Promise<string>} */
  async ensureSession() {
    if (this.conn && this.sessionId) return this.sessionId;
    this.sessionStatus = 'starting';
    this.emit();
    const executable = claudeExecutable();
    const child = spawn(process.execPath, [this.adapter], {
      cwd: this.root,
      env: executable ? { ...process.env, CLAUDE_CODE_EXECUTABLE: executable } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.stderrTail = [];
    child.stderr?.setEncoding('utf8').on('data', (/** @type {string} */ chunk) => {
      this.stderrTail.push(...chunk.split('\n').filter(Boolean));
      this.stderrTail = this.stderrTail.slice(-20);
    });
    child.on('exit', code => {
      if (code) this.logger.warn(`Claude exited with code ${code}:\n${this.stderrTail.slice(-5).join('\n')}`);
      if (this.child !== child) return;
      this.resetSession();
    });

    const app = acp.client({ name: 'astro-claude-comments' })
      .onRequest('session/request_permission', ({ params }) => this.askPermission(params))
      .onNotification('session/update', ({ params }) => this.onUpdate(params));
    if (!child.stdin || !child.stdout) throw new Error('Claude did not start');
    const conn = app.connect(acp.ndJsonStream(
      /** @type {WritableStream<Uint8Array>} */ (Writable.toWeb(child.stdin)),
      /** @type {ReadableStream<Uint8Array>} */ (/** @type {unknown} */ (Readable.toWeb(child.stdout))),
    ));
    this.conn = conn;
    try {
      await conn.agent.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
      const session = await conn.agent.request('session/new', {
        cwd: this.root,
        mcpServers: [],
        _meta: { systemPrompt: { append: this.systemPrompt } },
      });
      // In auto mode a classifier reviews tool calls in place of a prompt and blocks the risky ones.
      // A permission request that still reaches the client shows in the panel.
      await conn.agent.request('session/set_mode', { sessionId: session.sessionId, modeId: 'auto' });
      this.sessionId = session.sessionId;
      this.sessionStatus = 'ready';
      this.logger.info('Claude session ready for page comments');
      return session.sessionId;
    } catch (error) {
      // A session that fails to start is stopped, so the next comment starts a new one.
      if (this.child === child) this.resetSession();
      child.kill();
      throw error;
    }
  }

  resetSession() {
    for (const p of [...this.permissions]) p.resolve(null);
    this.conn?.close(new Error('Claude exited'));
    this.conn = null;
    this.sessionId = null;
    this.child = null;
    this.sessionStatus = 'off';
    this.emit();
  }

  /**
   * @param {import('@agentclientprotocol/sdk').RequestPermissionRequest} params
   * @returns {Promise<import('@agentclientprotocol/sdk').RequestPermissionResponse>}
   */
  async askPermission(params) {
    const id = this.nextPermissionId++;
    /** @type {string | null} */
    const optionId = await new Promise(resolve => {
      this.permissions.push({
        id,
        title: params.toolCall.title ?? 'Use a tool',
        options: params.options.map(o => ({ optionId: o.optionId, name: o.name, kind: o.kind })),
        resolve,
      });
      this.emit();
    });
    this.permissions = this.permissions.filter(p => p.id !== id);
    this.emit();
    return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
  }

  /** @param {import('@agentclientprotocol/sdk').SessionNotification} params */
  onUpdate(params) {
    const comment = this.current;
    if (!comment || params.sessionId !== this.sessionId) return;
    const update = params.update;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        // Text without a message id is a notice the CLI adds outside Claude's reply, such as Remote Control's.
        if (update.content.type !== 'text' || !update.messageId) return;
        if (this.replyClosed) {
          comment.reply = '';
          this.replyClosed = false;
        } else if (update.messageId && this.messageId && update.messageId !== this.messageId && comment.reply) {
          comment.reply += '\n\n';
        }
        this.messageId = update.messageId ?? this.messageId;
        comment.reply += update.content.text;
        break;
      case 'tool_call':
      case 'tool_call_update':
        if (update.title) comment.activity = update.title;
        if (update.sessionUpdate === 'tool_call') this.replyClosed = true;
        // The kind arrives with the tool call, the file locations often only with a later update.
        if (update.kind) this.toolKinds.set(update.toolCallId, update.kind);
        if (this.toolKinds.get(update.toolCallId) === 'edit') {
          for (const { path } of update.locations ?? []) {
            const relative = path.startsWith(`${this.root}/`) ? path.slice(this.root.length + 1) : path;
            if (!comment.files.includes(relative)) comment.files.push(relative);
          }
        }
        break;
      default:
        return;
    }
    this.emit();
  }

  /**
   * A file in the project changed on disk. While a comment runs, the change is one of its edits, whichever tool made it.
   * Astro's own files in `.astro/` are left out.
   * @param {string} path
   */
  fileChanged(path) {
    const comment = this.current;
    if (!comment || !path.startsWith(`${this.root}/`)) return;
    const relative = path.slice(this.root.length + 1);
    if (relative.startsWith('.astro/') || comment.files.includes(relative)) return;
    comment.files.push(relative);
    this.emit();
  }

  dispose() {
    // The server this agent reported to may be closed already.
    this.onChange = () => {};
    const child = this.child;
    this.resetSession();
    child?.kill();
  }
}
