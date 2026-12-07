// @ts-check
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import { pageSources } from './source.js';

/**
 * @typedef {{ text: string, context: string, heading: string, source: string }} Quote
 * @typedef {{ level: number, text: string }} PageHeading
 * @typedef {{
 *   path: string,
 *   title: string,
 *   section: string,
 *   url?: string,
 *   headings?: PageHeading[],
 *   sectionSource?: string
 * }} PageInfo
 * @typedef {{ data: string, mimeType: string, label: string }} Screenshot
 * @typedef {{ comment: string, page: PageInfo, quote: Quote | null, screenshots?: Screenshot[], config?: ConfigChoice[] }} NewComment
 * @typedef {'queued' | 'working' | 'awaiting' | 'done' | 'failed' | 'cancelled'} Status
 * @typedef {{ id: number, comment: string, path: string, quote: string, status: Status, activity: string, reply: string, files: string[] }} CommentState
 * @typedef {{ id: number, title: string, options: { optionId: string, name: string, kind: string }[] }} PermissionState
 * @typedef {'claude' | 'opencode'} AgentId
 * @typedef {{ id: string, name: string, category: string, value: string, options: { value: string, name: string }[] }} ConfigOption
 * @typedef {{ configId: string, value: string }} ConfigChoice
 * @typedef {{ agent: AgentId, session: 'off' | 'starting' | 'ready', options: ConfigOption[], configError: string, comments: CommentState[], permission: PermissionState | null }} PanelState
 */

/** The order matters: a model change can replace the available effort levels. */
const CONFIG_IDS = ['model', 'effort'];
/** @type {Record<AgentId, string>} */
const AGENT_NAMES = { claude: 'Claude', opencode: 'OpenCode' };

const SYSTEM_PROMPT = `You run behind the comment panel of this site's dev server. Each prompt is one comment that the reviewer left on a page of the running site. Apply it to the source files in this repository, then stop.

- When the prompt names the page's route, page file or content file, start from them instead of searching the project for the page.
- "Route file" is the file Astro uses to render the page. "Content file" holds the page's text when it comes from a content collection. Edit the content file for copy and the route file for layout or markup.
- "Headings" lists the page's sections in order. "Section in view" is only where the reviewer had scrolled when they sent the comment.
- Quoted text is copied from the rendered page. The source can differ in markup, so search for its words. "Rendered inside" names the template around the quote.
- A comment with no quote is about the page, or about the section it names.
- Screenshots, when attached, show the page as the reviewer saw it. A yellow outline marks the quoted text.
- If the comment asks a question or is unclear, answer it without editing.
- Edit files only. Do not commit, push, build, or start a server: the reviewer watches the dev server reload.
- You are a delegate of the comment panel, not an interactive session.
- When the edit depends on the reviewer choosing between options, ask which one and end the reply with a line that contains only [[awaiting]].
- End with one or two sentences: what you changed and in which file.`;

/** The line an agent ends its reply with when it needs the reviewer's choice before it can edit. */
const AWAITING_MARKER = '[[awaiting]]';

/**
 * Takes the awaiting marker out of a reply.
 * @param {string} reply
 * @returns {{ awaiting: boolean, reply: string }} whether the reply carried the marker, and the reply without its line
 */
function readAwaiting(reply) {
  const lines = reply.split('\n');
  const kept = lines.filter(line => line.trim().replace(/[`*_]/g, '') !== AWAITING_MARKER);
  return { awaiting: kept.length !== lines.length, reply: kept.join('\n').trim() };
}

/**
 * @param {NewComment} c
 * @param {ReturnType<typeof pageSources>} sources
 */
function formatPrompt(c, sources) {
  const lines = [`Page: ${c.page.path} (title: ${JSON.stringify(c.page.title)})`];
  if (c.page.url) lines.push(`URL: ${c.page.url}`);
  if (sources.route) {
    const params = Object.entries(sources.params ?? {}).map(([name, value]) => `${name}: ${JSON.stringify(value)}`).join(', ');
    lines.push(`Route: ${sources.route}${params ? ` (${params})` : ''}`);
  }
  if (sources.pageFile) lines.push(`Route file: ${sources.pageFile}`);
  if (sources.contentFiles?.length) lines.push(`Content file: ${sources.contentFiles.join(', ')}`);
  if (c.page.headings?.length) {
    lines.push('Headings:');
    lines.push(...c.page.headings.map(heading => `- h${heading.level} ${JSON.stringify(heading.text)}`));
  }
  if (c.quote) {
    lines.push('', 'Quoted text:', '"""', c.quote.text, '"""');
    if (c.quote.context && c.quote.context !== c.quote.text) lines.push('', 'In this passage:', '"""', c.quote.context, '"""');
    if (c.quote.heading) lines.push('', `Section: ${JSON.stringify(c.quote.heading)}`);
    if (c.quote.source) lines.push(`Rendered inside: ${c.quote.source}`);
  } else {
    if (c.page.section) lines.push(`Section in view: ${JSON.stringify(c.page.section)}`);
    if (c.page.sectionSource) lines.push(`Section source: ${c.page.sectionSource}`);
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

/** The prefix that marks a commit as an edit the comment panel made. */
const COMMIT_PREFIX = '[agentic-edit]';
/** The longest subject, in characters, that a commit gets. */
const MAX_SUBJECT = 72;

/**
 * The one-line subject of a comment's commit: the agent's closing summary, or the comment's first line when the agent gave none.
 * @param {string} reply
 * @param {string} comment
 */
function commitSubject(reply, comment) {
  const line = [reply, comment]
    .flatMap(text => text.split('\n'))
    .map(text => text.replace(/^(?:#{1,6}|[-*+>])\s+/, '').replace(/\s+/g, ' ').trim())
    .find(Boolean) ?? '';
  const room = MAX_SUBJECT - COMMIT_PREFIX.length - 1;
  const summary = line.length > room ? `${line.slice(0, room - 1)}…` : line;
  return `${COMMIT_PREFIX} ${summary}`;
}

/**
 * Commits the files that a comment changed, in one commit summarising the agent's reply.
 * A project that is not a git repository gets no commit.
 * @param {string} root
 * @param {string[]} files paths relative to `root`
 * @param {string} subject
 * @param {string} path the page the comment is about
 * @param {string} quote
 * @returns {string | null} the new commit's short hash, or null when the files have nothing to commit
 */
function commitChanges(root, files, subject, path, quote) {
  if (!files.length) return null;
  const git = (/** @type {string[]} */ args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  try {
    git(['rev-parse', '--is-inside-work-tree']);
  } catch {
    return null;
  }
  git(['add', '-A', '--', ...files]);
  // An edit that ends where it started leaves nothing staged.
  if (!git(['diff', '--cached', '--name-only', '-z', '--', ...files])) return null;
  const body = [`Page: ${path}`, ...(quote ? [`Quote: ${quote}`] : [])].join('\n\n');
  git(['commit', '--quiet', '-m', subject, '-m', body, '--', ...files]);
  return git(['rev-parse', '--short', 'HEAD']).trim();
}

/**
 * @param {string} override the environment variable that names a binary to use
 * @param {string} command the binary to look for on PATH
 * @returns {string | undefined}
 */
function executable(override, command) {
  if (process.env[override]) return process.env[override];
  try {
    return execFileSync('which', [command], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

const claudeExecutable = () => executable('CLAUDE_CODE_EXECUTABLE', 'claude');
const opencodeExecutable = () => executable('OPENCODE_EXECUTABLE', 'opencode');

/**
 * One Claude Code or OpenCode session over ACP, started when the panel opens and kept for the life of the dev server.
 * Comments run one at a time, in the order they arrive.
 */
export class CommentAgent {
  /** @type {AgentId} */
  agent = 'claude';
  /** Models and reasoning levels the running session offers. @type {ConfigOption[]} */
  configOptions = [];
  /** Choices saved by the panel, applied when a session starts. @type {Map<string, string>} */
  config = new Map();
  /** Values the running session has applied. @type {Map<string, string>} */
  applied = new Map();
  configError = '';
  /** @type {Promise<string> | null} */
  starting = null;
  generation = 0;
  /** Whether the running adapter can resume a session that ended. */
  canLoad = false;
  /** The session that the last connection lost, kept so a retry can resume its context. @type {{ agent: AgentId, sessionId: string } | null} */
  lost = null;
  /** Whether the running session has answered a comment. A session that has not is replaced by the one a retry resumes. */
  prompted = false;
  /** The comments that resume `lost` when they run. @type {Set<number>} */
  resume = new Set();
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
   * @param {{ root: string, srcDir?: string, base?: string, adapter: string, instructions?: string, agent?: AgentId, logger: import('astro').AstroIntegrationLogger, onChange: (state: PanelState) => void }} options
   */
  constructor({ root, srcDir, base, adapter, instructions, agent, logger, onChange }) {
    this.root = root;
    this.srcDir = srcDir ?? join(root, 'src');
    this.base = base ?? '/';
    this.adapter = adapter;
    this.agent = agent === 'opencode' ? 'opencode' : 'claude';
    this.systemPrompt = instructions?.trim() ? `${SYSTEM_PROMPT}\n\n${instructions.trim()}` : SYSTEM_PROMPT;
    this.logger = logger;
    this.onChange = onChange;
  }

  /** @returns {PanelState} */
  state() {
    const first = this.permissions[0];
    const permission = first ? { id: first.id, title: first.title, options: first.options } : null;
    return { agent: this.agent, session: this.sessionStatus, options: this.configOptions, configError: this.configError, comments: this.comments, permission };
  }

  emit() {
    this.onChange(this.state());
  }

  /** @param {AgentId} agent */
  setAgent(agent) {
    if ((agent !== 'claude' && agent !== 'opencode') || agent === this.agent) return;
    this.agent = agent;
    this.config.clear();
    this.configOptions = [];
    this.configError = '';
    const child = this.child;
    this.resetSession();
    // Another agent cannot resume this session.
    this.lost = null;
    this.resume.clear();
    child?.kill();
  }

  /** Stops the session and starts a new one, so the agent has no context from the earlier comments. */
  restart() {
    // A restart would make the running comment fail with the session it loses.
    if (this.current) return;
    const child = this.child;
    // The next start must not wait for a start that the restart has replaced.
    this.starting = null;
    this.resetSession();
    // A restart is the reviewer asking for a fresh context, so a retry must not bring the old one back.
    this.lost = null;
    this.resume.clear();
    child?.kill();
    void this.ensureSession().catch(error => {
      this.logger.warn(`Could not restart the agent: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** @returns {{ command: string, args: string[], env: NodeJS.ProcessEnv }} */
  adapterProcess() {
    if (this.agent === 'opencode') {
      const executable = opencodeExecutable();
      if (!executable) throw new Error('opencode was not found on PATH');
      return { command: executable, args: ['acp'], env: process.env };
    }
    const executable = claudeExecutable();
    return {
      command: process.execPath,
      args: [this.adapter],
      env: executable ? { ...process.env, CLAUDE_CODE_EXECUTABLE: executable } : process.env,
    };
  }

  /** @param {import('@agentclientprotocol/sdk').SessionConfigOption[] | null | undefined} options */
  updateOptions(options) {
    this.configOptions = (options ?? [])
      .filter(option => option.type === 'select' && (option.id === 'model' || option.category === 'thought_level'))
      .map(option => {
        const select = /** @type {import('@agentclientprotocol/sdk').SessionConfigSelect} */ (option);
        return {
          id: option.id,
          name: option.name,
          category: option.category ?? '',
          value: select.currentValue,
          options: /** @type {import('@agentclientprotocol/sdk').SessionConfigSelectOptions} */ (select.options)
            .flatMap(group => 'options' in group ? group.options : [group])
            .map(value => ({ value: value.value, name: value.name })),
        };
      });
  }

  /** Choices the panel sends on hello and with each comment, in model-then-effort order. @param {ConfigChoice[]} choices */
  rememberConfigs(choices) {
    let changed = false;
    for (const configId of CONFIG_IDS) {
      const value = choices.find(c => c.configId === configId)?.value;
      if (typeof value !== 'string') continue;
      const option = this.configOptions.find(o => o.id === configId);
      if (option && !option.options.some(v => v.value === value)) continue;
      if (this.config.get(configId) === value) continue;
      this.config.set(configId, value);
      changed = true;
    }
    if (!changed) return;
    this.configError = '';
    this.emit();
    if (this.conn && this.sessionId) void this.applyPendingConfig(this.sessionId);
  }

  /** @param {ConfigChoice} choice */
  setConfigOption(choice) {
    this.rememberConfigs([choice]);
  }

  /** @returns {Promise<void>} */
  async applyPendingConfig(sessionId) {
    for (const configId of CONFIG_IDS) {
      const value = this.config.get(configId);
      if (value === undefined || this.applied.get(configId) === value) continue;
      await this.applyConfig({ configId, value }, sessionId);
    }
  }

  /** @param {ConfigChoice} choice @param {string} sessionId */
  async applyConfig({ configId, value }, sessionId) {
    const conn = this.conn;
    if (!conn) return;
    try {
      const result = await conn.agent.request('session/set_config_option', { sessionId, configId, value });
      this.updateOptions(result.configOptions);
      this.applied.set(configId, value);
      this.configError = '';
    } catch (error) {
      // The running session keeps its value; drop the choice the panel sent if it was never applied.
      const previous = this.applied.get(configId);
      if (previous === undefined) this.config.delete(configId);
      else this.config.set(configId, previous);
      this.configError = `${configId}: ${failureText(error)}`;
      this.logger.warn(`Could not set ${configId}: ${failureText(error)}`);
    }
    this.emit();
  }

  /** @param {NewComment} input */
  add(input) {
    const comment = input.comment?.trim();
    if (!comment) return;
    if (input.config?.length) this.rememberConfigs(input.config);
    const id = this.nextId++;
    const screenshots = validScreenshots(input.screenshots);
    if (screenshots.length < (input.screenshots?.length ?? 0)) {
      this.logger.warn('Left out screenshots that were not JPEG, PNG or WebP, over 5 MB, or after the fourth');
    }
    if (screenshots.length) this.images.set(id, screenshots);
    const sources = pageSources({ root: this.root, srcDir: this.srcDir, base: this.base, pathname: input.page.path, title: input.page.title });
    this.prompts.set(id, formatPrompt({ ...input, comment, screenshots }, sources));
    this.comments.push({
      id,
      comment,
      path: input.page.path,
      quote: input.quote?.text ?? '',
      status: 'queued',
      activity: '',
      reply: '',
      files: [],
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
      this.resume.delete(id);
      this.emit();
    } else if (comment === this.current && this.conn && this.sessionId) {
      for (const p of [...this.permissions]) p.resolve(null);
      void this.conn.agent.notify('session/cancel', { sessionId: this.sessionId });
    }
  }

  /**
   * Queues a failed comment again. It waits for the comment that runs, and its run resumes the session that failed,
   * so the agent keeps the earlier comments' context. Files that the failed run changed stay this comment's edits.
   * @param {{ id: number }} target
   */
  retry({ id }) {
    const comment = this.comments.find(c => c.id === id);
    if (!comment || comment.status !== 'failed') return;
    comment.reply = '';
    comment.status = 'queued';
    this.resume.add(id);
    this.emit();
    void this.pump();
  }

  /**
   * Commits the files that a finished comment changed. A file outside the repository is left out.
   * @param {CommentState} comment
   */
  commit(comment) {
    const files = comment.files.filter(file => file && !file.startsWith('/') && !file.split('/').includes('..'));
    try {
      const hash = commitChanges(this.root, files, commitSubject(comment.reply, comment.comment), comment.path, comment.quote);
      if (hash) this.logger.info(`Committed the comment's changes as ${hash}`);
    } catch (error) {
      this.logger.warn(`Could not commit the comment's changes: ${failureText(error)}`);
    }
  }

  async pump() {
    if (this.current) return;
    const next = this.comments.find(c => c.status === 'queued');
    if (!next) return;
    // The next comment answers every reply that was waiting for the reviewer's choice.
    for (const earlier of this.comments) if (earlier.status === 'awaiting') earlier.status = 'done';
    this.current = next;
    next.status = 'working';
    next.activity = `Starting ${AGENT_NAMES[this.agent]}…`;
    this.emit();
    // The comment runs once, so its screenshots are freed whether or not the prompt goes through.
    const images = this.images.get(next.id) ?? [];
    this.images.delete(next.id);
    try {
      const sessionId = await this.ensureSession({ resume: this.resume.delete(next.id) });
      await this.applyPendingConfig(sessionId);
      next.activity = '';
      this.replyClosed = false;
      this.emit();
      /** @type {import('@agentclientprotocol/sdk').ContentBlock[]} */
      const prompt = [];
      // OpenCode puts assistant-only text outside the user's message, which is the closest it gets to a system prompt.
      if (this.agent === 'opencode') prompt.push({ type: 'text', text: this.systemPrompt, annotations: { audience: ['assistant'] } });
      // Images come before the text about them.
      prompt.push(...images.map(({ data, mimeType }) => ({ type: /** @type {const} */ ('image'), data, mimeType })));
      prompt.push({ type: 'text', text: this.prompts.get(next.id) ?? next.comment });
      this.prompted = true;
      const result = await /** @type {import('@agentclientprotocol/sdk').ClientConnection} */ (this.conn).agent.request('session/prompt', { sessionId, prompt });
      if (result.stopReason === 'cancelled') {
        next.status = 'cancelled';
      } else {
        const read = readAwaiting(next.reply);
        next.reply = read.reply;
        next.status = read.awaiting ? 'awaiting' : 'done';
        this.commit(next);
      }
    } catch (error) {
      next.status = 'failed';
      next.reply = failureText(error);
    }
    next.activity = '';
    this.current = null;
    this.emit();
    void this.pump();
  }

  /**
   * @param {{ resume?: boolean }} [options] whether the run must resume the session that failed
   * @returns {Promise<string>}
   */
  async ensureSession({ resume = false } = {}) {
    // Only a session that answered no comment since the failure holds the context the retry wants;
    // a newer session is the better one to keep.
    if (resume && this.lost && this.lost.agent === this.agent && !this.prompted) {
      const resumed = await this.resumeSession();
      if (resumed) return resumed;
    }
    if (this.conn && this.sessionId) return this.sessionId;
    if (this.starting) return this.starting;
    const starting = this.startSession().finally(() => {
      // A restart clears this before the old start settles, and the old start must not clear the new one.
      if (this.starting === starting) this.starting = null;
    });
    this.starting = starting;
    return starting;
  }

  /**
   * Makes the connection hold the session that failed again, so the agent keeps the earlier comments' context.
   * A start of its own is reused, so a retry never runs two adapters. An adapter that cannot resume keeps the session it started.
   * @returns {Promise<string>}
   */
  async resumeSession() {
    const lost = this.lost;
    // One retry resumes the session; a later one runs in the session that this one leaves behind.
    this.lost = null;
    const current = await this.ensureSession();
    const conn = this.conn;
    if (!conn || !this.canLoad || this.sessionId === lost.sessionId) return current;
    try {
      const session = await conn.agent.request('session/load', { sessionId: lost.sessionId, cwd: this.root, mcpServers: [] });
      this.sessionId = lost.sessionId;
      this.prompted = false;
      this.applied.clear();
      this.updateOptions(session?.configOptions);
      this.emit();
      return this.sessionId;
    } catch (error) {
      this.logger.warn(`Could not resume the earlier session: ${failureText(error)}`);
      // The connection it was loading on may have gone with it, and the next step starts a new one.
      return this.conn && this.sessionId ? current : null;
    }
  }

  /** @returns {Promise<string>} */
  async startSession() {
    if (this.conn && this.sessionId) return this.sessionId;
    const generation = this.generation;
    const name = AGENT_NAMES[this.agent];
    this.sessionStatus = 'starting';
    this.emit();
    const { command, args, env } = this.adapterProcess();
    const child = spawn(command, args, {
      cwd: this.root,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.stderrTail = [];
    child.stderr?.setEncoding('utf8').on('data', (/** @type {string} */ chunk) => {
      this.stderrTail.push(...chunk.split('\n').filter(Boolean));
      this.stderrTail = this.stderrTail.slice(-20);
    });
    child.on('exit', code => {
      if (code) this.logger.warn(`${name} exited with code ${code}:\n${this.stderrTail.slice(-5).join('\n')}`);
      if (this.child !== child) return;
      this.resetSession();
    });

    const app = acp.client({ name: 'astro-agentic-editor' })
      .onRequest('session/request_permission', ({ params }) => this.askPermission(params))
      .onNotification('session/update', ({ params }) => this.onUpdate(params));
    if (!child.stdin || !child.stdout) throw new Error(`${name} did not start`);
    const conn = app.connect(acp.ndJsonStream(
      /** @type {WritableStream<Uint8Array>} */ (Writable.toWeb(child.stdin)),
      /** @type {ReadableStream<Uint8Array>} */ (/** @type {unknown} */ (Readable.toWeb(child.stdout))),
    ));
    this.conn = conn;
    const current = () => generation === this.generation;
    try {
      const initialized = await conn.agent.request('initialize', { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} });
      this.canLoad = !!initialized.agentCapabilities?.loadSession;
      if (!current()) throw new Error('Session was replaced');
      const session = await conn.agent.request('session/new', {
        cwd: this.root,
        mcpServers: [],
        ...(this.agent === 'claude' ? { _meta: { systemPrompt: { append: this.systemPrompt } } } : {}),
      });
      if (!current()) throw new Error('Session was replaced');
      this.updateOptions(session.configOptions);
      this.emit();
      this.sessionId = session.sessionId;
      this.prompted = false;
      // In Claude's auto mode a classifier reviews tool calls in place of a prompt and blocks the risky ones.
      // A permission request that still reaches the client shows in the panel.
      if (this.agent === 'claude') await conn.agent.request('session/set_mode', { sessionId: session.sessionId, modeId: 'auto' });
      if (!current()) throw new Error('Session was replaced');
      await this.applyPendingConfig(session.sessionId);
      if (!current()) throw new Error('Session was replaced');
      this.sessionStatus = 'ready';
      this.logger.info(`${name} session ready for page comments`);
      this.emit();
      return session.sessionId;
    } catch (error) {
      // A session that fails to start is stopped, so the next comment starts a new one.
      if (this.child === child) this.resetSession();
      child.kill();
      throw error;
    }
  }

  resetSession() {
    // The session that this connection loses is kept, so a retry can resume its context.
    if (this.sessionId) this.lost = { agent: this.agent, sessionId: this.sessionId };
    this.generation++;
    for (const p of [...this.permissions]) p.resolve(null);
    this.conn?.close(new Error('Agent exited'));
    this.conn = null;
    this.sessionId = null;
    this.child = null;
    this.canLoad = false;
    this.prompted = false;
    this.applied.clear();
    this.configError = '';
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
    if (params.sessionId !== this.sessionId) return;
    const update = params.update;
    // Model or agent changes can arrive with no comment running.
    if (update.sessionUpdate === 'config_option_update') {
      this.updateOptions(update.configOptions);
      this.emit();
      return;
    }
    const comment = this.current;
    if (!comment) return;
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
