import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { RequestError } from '@agentclientprotocol/sdk';
import { CommentAgent } from '../src/agent.js';

/** An agent whose session is a stub that records each `session/prompt` and answers it at once. */
function stubbedAgent(root = '/site') {
  /** @type {any[]} */
  const prompts = [];
  const agent = new CommentAgent({
    root,
    adapter: '/adapter.js',
    logger: /** @type {any} */ ({ info() {}, warn() {} }),
    onChange() {},
  });
  agent.ensureSession = async () => {
    agent.conn = /** @type {any} */ ({
      agent: {
        request: async (/** @type {string} */ method, /** @type {any} */ params) => {
          if (method === 'session/prompt') prompts.push(params.prompt);
          return { stopReason: 'end_turn' };
        },
      },
    });
    agent.sessionId = 'session';
    return 'session';
  };
  return { agent, prompts };
}

const page = { path: '/posts/hello/', title: 'Hello', section: 'Intro' };

/** Waits until every queued comment has run. */
async function settle(/** @type {CommentAgent} */ agent) {
  while (agent.current || agent.comments.some(c => c.status === 'queued')) await new Promise(resolve => setTimeout(resolve, 1));
}

test('a comment without screenshots is sent as one text block', async () => {
  const { agent, prompts } = stubbedAgent();
  agent.add({ comment: 'Shorter, please.', page, quote: { text: 'A long sentence.', context: 'A long sentence. More.', heading: 'Intro', source: 'src/pages/index.astro:3:1' } });
  await settle(agent);
  assert.equal(prompts.length, 1);
  assert.deepEqual(prompts[0], [{
    type: 'text',
    text: [
      'Page: /posts/hello/ (title: "Hello")',
      '',
      'Quoted text:',
      '"""',
      'A long sentence.',
      '"""',
      '',
      'In this passage:',
      '"""',
      'A long sentence. More.',
      '"""',
      '',
      'Section: "Intro"',
      'Rendered inside: src/pages/index.astro:3:1',
      '',
      'Comment:',
      '"""',
      'Shorter, please.',
      '"""',
    ].join('\n'),
  }]);
  assert.equal(agent.comments[0].status, 'done');
});

test('a comment about the whole page names the section in view', async () => {
  const { agent, prompts } = stubbedAgent();
  agent.add({ comment: 'Add a summary.', page, quote: null });
  await settle(agent);
  assert.equal(prompts[0][0].text, 'Page: /posts/hello/ (title: "Hello")\nSection in view: "Intro"\n\nComment:\n"""\nAdd a summary.\n"""');
});

test('a comment names the page context, source files and outline', async t => {
  const root = mkdtempSync(join(tmpdir(), 'astro-agentic-prompt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src/pages/posts'), { recursive: true });
  mkdirSync(join(root, 'src/content/posts'), { recursive: true });
  writeFileSync(join(root, 'src/pages/posts/[slug].astro'), '');
  writeFileSync(join(root, 'src/content/posts/hello.md'), '---\ntitle: Hello\n---\n');
  const { agent, prompts } = stubbedAgent(root);
  agent.add({
    comment: 'Shorter, please.',
    page: {
      path: '/posts/hello/',
      title: 'Hello · Site',
      section: 'Intro',
      url: 'http://localhost:4321/posts/hello/',
      headings: [{ level: 2, text: 'Intro' }],
      sectionSource: 'src/layouts/Post.astro:93',
    },
    quote: null,
  });
  await settle(agent);
  assert.equal(prompts[0][0].text, [
    'Page: /posts/hello/ (title: "Hello · Site")',
    'URL: http://localhost:4321/posts/hello/',
    'Route: /posts/[slug]/ (slug: "hello")',
    'Route file: src/pages/posts/[slug].astro',
    'Content file: src/content/posts/hello.md',
    'Headings:',
    '- h2 "Intro"',
    'Section in view: "Intro"',
    'Section source: src/layouts/Post.astro:93',
    '',
    'Comment:',
    '"""',
    'Shorter, please.',
    '"""',
  ].join('\n'));
});

test('a cancelled queued comment is never sent, and its screenshots are freed', async () => {
  const { agent, prompts } = stubbedAgent();
  agent.current = /** @type {any} */ ({}); // Holds the queue while the comment is cancelled.
  agent.add({ comment: 'Never mind.', page, quote: null, screenshots: [{ data: 'AAAA', mimeType: 'image/jpeg', label: 'Visible area' }] });
  assert.equal(agent.images.size, 1);
  agent.cancel({ id: 1 });
  agent.current = null;
  await agent.pump();
  assert.equal(agent.comments[0].status, 'cancelled');
  assert.equal(prompts.length, 0);
  assert.equal(agent.images.size, 0);
});

test('screenshots go before the text, in order, and are freed once sent', async () => {
  const { agent, prompts } = stubbedAgent();
  agent.add({
    comment: 'Too much space here.',
    page,
    quote: null,
    screenshots: [
      { data: 'AAAA', mimeType: 'image/jpeg', label: 'Whole page, slice 1 of 2' },
      { data: 'BBBB', mimeType: 'image/jpeg', label: 'Whole page, slice 2 of 2' },
    ],
  });
  await settle(agent);
  const [first, second, text] = prompts[0];
  assert.deepEqual(first, { type: 'image', data: 'AAAA', mimeType: 'image/jpeg' });
  assert.deepEqual(second, { type: 'image', data: 'BBBB', mimeType: 'image/jpeg' });
  assert.equal(text.type, 'text');
  assert.match(text.text, /\nScreenshots, in order:\n1\. Whole page, slice 1 of 2\n2\. Whole page, slice 2 of 2\n\nComment:/);
  assert.equal(agent.images.size, 0);
  assert.equal('screenshots' in agent.comments[0], false);
});

test('screenshots Claude cannot take are left out', async () => {
  const { agent, prompts } = stubbedAgent();
  const warnings = /** @type {string[]} */ ([]);
  agent.logger = /** @type {any} */ ({ info() {}, warn: (/** @type {string} */ m) => warnings.push(m) });
  agent.add({
    comment: 'Check this.',
    page,
    quote: null,
    screenshots: [
      { data: 'AAAA', mimeType: 'image/svg+xml', label: 'wrong type' },
      { data: 'A'.repeat(5 * 1024 * 1024 + 1), mimeType: 'image/jpeg', label: 'too large' },
      { data: 'CCCC', mimeType: 'image/png', label: 'kept' },
    ],
  });
  await settle(agent);
  assert.deepEqual(prompts[0].slice(0, -1), [{ type: 'image', data: 'CCCC', mimeType: 'image/png' }]);
  assert.match(prompts[0].at(-1).text, /Screenshots, in order:\n1\. kept\n/);
  assert.equal(warnings.length, 1);
});

test('at most four screenshots are sent', async () => {
  const { agent, prompts } = stubbedAgent();
  const screenshots = ['1', '2', '3', '4', '5'].map(n => ({ data: `D${n}`, mimeType: 'image/jpeg', label: `slice ${n}` }));
  agent.add({ comment: 'Look.', page, quote: null, screenshots });
  await settle(agent);
  assert.deepEqual(prompts[0].slice(0, -1).map((/** @type {any} */ b) => b.data), ['D1', 'D2', 'D3', 'D4']);
});

test('a failed comment shows the error as its reply', async () => {
  const { agent } = stubbedAgent();
  const ensureSession = agent.ensureSession;
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    /** @type {any} */ (agent.conn).agent.request = async () => { throw new Error('Claude exited'); };
    return sessionId;
  };
  agent.stderrTail = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6'];
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.deepEqual(agent.comments[0], { id: 1, comment: 'Fix it.', path: '/posts/hello/', quote: '', status: 'failed', activity: '', reply: 'Claude exited', files: [] });
});

/**
 * A stubbed agent whose `session/prompt` fails with `error`.
 * @param {unknown} error
 */
function failingAgent(error) {
  const { agent } = stubbedAgent();
  const ensureSession = agent.ensureSession;
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    /** @type {any} */ (agent.conn).agent.request = async () => { throw error; };
    return sessionId;
  };
  return agent;
}

test('a failed comment shows the cause from the error details on one line after the message', async () => {
  const agent = failingAgent(new RequestError(-32603, 'Internal error', { details: 'Claude Code process exited with code 1. stderr: Warning: proxy unset\nError: Not logged in\n    at main (cli.js:1:1)' }));
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].reply, 'Internal error: Claude Code process exited with code 1. stderr: Warning: proxy unset Error: Not logged in at main (cli.js:1:1)');
});

test('a long cause is cut', async () => {
  const agent = failingAgent(new RequestError(-32603, 'Internal error', { details: `stderr: ${'x'.repeat(500)}` }));
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].reply, `Internal error: stderr: ${'x'.repeat(191)}…`);
});

test('an error that names its cause shows only its message, whatever data it carries', async () => {
  for (const data of [{ startupFailureReason: 'proxy_invalid' }, { details: 'unknown option --initialize-fields' }]) {
    const agent = failingAgent(RequestError.internalError(data, 'Invalid proxy URL in HTTPS_PROXY'));
    agent.add({ comment: 'Fix it.', page, quote: null });
    await settle(agent);
    assert.equal(agent.comments[0].reply, 'Internal error: Invalid proxy URL in HTTPS_PROXY');
  }
});

test('a cancelled running comment shows no error', async () => {
  const { agent } = stubbedAgent();
  const ensureSession = agent.ensureSession;
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    /** @type {any} */ (agent.conn).agent.request = async () => ({ stopReason: 'cancelled' });
    return sessionId;
  };
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'cancelled');
  assert.equal(agent.comments[0].reply, '');
});

test('a file that changes while a comment runs is one of its edits, whichever tool changed it', async () => {
  const { agent } = stubbedAgent();
  const ensureSession = agent.ensureSession;
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    /** @type {any} */ (agent.conn).agent.request = async () => {
      agent.fileChanged('/site/src/pages/index.astro');
      agent.fileChanged('/site/src/pages/index.astro');
      agent.fileChanged('/site/.astro/data-store.json');
      agent.fileChanged('/elsewhere/notes.md');
      return { stopReason: 'end_turn' };
    };
    return sessionId;
  };
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.deepEqual(agent.comments[0].files, ['src/pages/index.astro']);
});

test('a file that changes while no comment runs is not recorded', async () => {
  const { agent } = stubbedAgent();
  agent.add({ comment: 'What is this?', page, quote: null });
  await settle(agent);
  agent.fileChanged('/site/src/pages/index.astro');
  assert.deepEqual(agent.comments[0].files, []);
});

/** A stubbed agent whose reply streams `text` on every prompt. */
function replyingAgent(/** @type {() => string} */ text) {
  const { agent } = stubbedAgent();
  const ensureSession = agent.ensureSession;
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    /** @type {any} */ (agent.conn).agent.request = async () => {
      agent.onUpdate({ sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: text() } } });
      return { stopReason: 'end_turn' };
    };
    return sessionId;
  };
  return agent;
}

test('a reply that ends with the awaiting marker waits for the reviewer', async () => {
  const agent = replyingAgent(() => 'Which do you want:\n- Freight train\n- Baggage system\n\n`[[awaiting]]`');
  agent.add({ comment: 'What other ideas do you have?', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'awaiting');
  assert.equal(agent.comments[0].reply, 'Which do you want:\n- Freight train\n- Baggage system');
});

test('the next comment answers a reply that waited for the reviewer', async () => {
  let text = 'Pick one.\n[[awaiting]]';
  const agent = replyingAgent(() => text);
  agent.add({ comment: 'Which?', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'awaiting');
  text = 'Used the freight train.';
  agent.add({ comment: 'The freight train.', page, quote: null });
  await settle(agent);
  assert.deepEqual(agent.comments.map(c => c.status), ['done', 'done']);
});

test('a cancelled comment keeps the awaiting marker out of its status', async () => {
  const { agent } = stubbedAgent();
  const ensureSession = agent.ensureSession;
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    /** @type {any} */ (agent.conn).agent.request = async () => {
      agent.onUpdate({ sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Stopped.\n[[awaiting]]' } } });
      return { stopReason: 'cancelled' };
    };
    return sessionId;
  };
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'cancelled');
  assert.equal(agent.comments[0].reply, 'Stopped.\n[[awaiting]]');
});

/**
 * An ACP adapter that answers every request at once. `FAKE_ACP_FAIL` names a request it answers with an error,
 * `FAKE_ACP_EXIT` one at which it exits with code 1. `FAKE_ACP_ERROR`, in JSON, replaces the error it answers with.
 * It lives outside `test/`, where `node --test` would run it.
 */
const FAKE_ADAPTER = `
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const options = process.env.FAKE_ACP_OPTIONS ? JSON.parse(process.env.FAKE_ACP_OPTIONS) : null;
const results = {
  initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] },
  'session/load': { configOptions: options ?? [] },
  'session/prompt': { stopReason: 'end_turn' },
};
let sessions = 0;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  console.error('got ' + method);
  if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify({ method, params }) + '\\n');
  if (method === process.env.FAKE_ACP_EXIT) process.exit(1);
  if (method === process.env.FAKE_ACP_FAIL) send({ id, error: process.env.FAKE_ACP_ERROR ? JSON.parse(process.env.FAKE_ACP_ERROR) : { code: -32603, message: method + ' failed' } });
  else if (method === 'session/new') send({ id, result: { sessionId: 'fake-session-' + process.pid + '-' + ++sessions, configOptions: options ?? [] } });
  else if (method === 'session/set_config_option') {
    const option = options?.find(o => o.id === params.configId);
    if (option) option.currentValue = params.value;
    send({ id, result: { configOptions: options ?? [] } });
  } else send({ id, result: results[method] ?? {} });
});
`;
const fakeDir = mkdtempSync(join(tmpdir(), 'astro-agentic-editor-'));
const fakeAdapter = join(fakeDir, 'adapter.mjs');
writeFileSync(fakeAdapter, FAKE_ADAPTER);
after(() => rmSync(fakeDir, { recursive: true, force: true }));

/**
 * An agent that starts the fake adapter, with `env` set while the test runs.
 * Returns the states sent to the panel, the logged warnings and every adapter process the agent started.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} env
 * @param {string} [root]
 */
function adapterAgent(t, env = {}, root = fakeDir) {
  /** @type {import('../src/agent.js').PanelState[]} */
  const states = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  const agent = new CommentAgent({
    root,
    adapter: fakeAdapter,
    logger: /** @type {any} */ ({ info() {}, warn: (/** @type {string} */ m) => warnings.push(m) }),
    onChange: state => states.push(JSON.parse(JSON.stringify(state))),
  });
  let child = agent.child;
  Object.defineProperty(agent, 'child', {
    get: () => child,
    set: value => {
      if (value) children.push(value);
      child = value;
    },
  });
  const logFile = join(fakeDir, `log-${children.length}-${Math.random().toString(36).slice(2)}.jsonl`);
  writeFileSync(logFile, '');
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  setEnv({ FAKE_ACP_LOG: logFile, ...env });
  t.after(() => {
    agent.dispose();
    for (const c of children) c.kill();
    setEnv(saved);
  });
  /** Every request the fake adapter received, in order. */
  const log = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { agent, states, warnings, children, log };
}

const ENV_KEYS = ['FAKE_ACP_FAIL', 'FAKE_ACP_EXIT', 'FAKE_ACP_ERROR', 'FAKE_ACP_LOG', 'FAKE_ACP_OPTIONS', 'OPENCODE_EXECUTABLE'];

/** @param {Record<string, string | undefined>} env */
function setEnv(env) {
  for (const key of ENV_KEYS) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
}

/**
 * Whether the process has exited, or exits within two seconds.
 * @param {import('node:child_process').ChildProcess} child
 */
function exits(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 2000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

test('the first comment starts one session, and later comments use it', async t => {
  const { agent, states, children } = adapterAgent(t);
  agent.add({ comment: 'First.', page, quote: null });
  await settle(agent);
  agent.add({ comment: 'Second.', page, quote: null });
  await settle(agent);
  assert.deepEqual(agent.comments.map(c => c.status), ['done', 'done']);
  assert.equal(states.at(-1)?.session, 'ready');
  assert.equal(children.length, 1);
});

for (const method of ['initialize', 'session/new', 'session/set_mode']) {
  test(`a start that fails at ${method} fails the comment, stops the adapter and turns the session off`, async t => {
    const { agent, states, children } = adapterAgent(t, { FAKE_ACP_FAIL: method });
    agent.add({ comment: 'Fix it.', page, quote: null });
    await settle(agent);
    assert.equal(agent.comments[0].status, 'failed');
    assert.equal(agent.comments[0].reply, `${method} failed`);
    assert.equal(states.at(-1)?.comments[0].status, 'failed');
    assert.equal(states.at(-1)?.session, 'off');
    assert.equal(agent.child, null);
    assert.ok(await exits(children[0]), 'the adapter is still running');
  });
}

/** The error the ACP SDK sends for an adapter whose Claude CLI exits at the start. */
const CLI_EXITED = { code: -32603, message: 'Internal error', data: { details: 'Claude Code process exited with code 1. stderr: Not logged in' } };

for (const method of ['session/new', 'session/prompt']) {
  test(`a failure at ${method} shows the cause from the error details`, async t => {
    const { agent } = adapterAgent(t, { FAKE_ACP_FAIL: method, FAKE_ACP_ERROR: JSON.stringify(CLI_EXITED) });
    agent.add({ comment: 'Fix it.', page, quote: null });
    await settle(agent);
    assert.equal(agent.comments[0].status, 'failed');
    assert.equal(agent.comments[0].reply, 'Internal error: Claude Code process exited with code 1. stderr: Not logged in');
  });
}

test('a comment queued during a failed start gets a clean start of its own', async t => {
  const { agent, states, children } = adapterAgent(t, { FAKE_ACP_FAIL: 'session/new' });
  agent.add({ comment: 'First.', page, quote: null });
  agent.add({ comment: 'Second.', page, quote: null });
  assert.equal(agent.comments[1].status, 'queued');
  await settle(agent);
  assert.deepEqual(agent.comments.map(c => [c.status, c.reply]), [['failed', 'session/new failed'], ['failed', 'session/new failed']]);
  assert.equal(states.at(-1)?.session, 'off');
  assert.equal(children.length, 2);
  for (const child of children) assert.ok(await exits(child), 'an adapter is still running');
});

test('after a failed start, the next comment starts a new session', async t => {
  const { agent, states, children } = adapterAgent(t, { FAKE_ACP_FAIL: 'session/new' });
  agent.add({ comment: 'First.', page, quote: null });
  await settle(agent);
  delete process.env.FAKE_ACP_FAIL;
  agent.add({ comment: 'Second.', page, quote: null });
  await settle(agent);
  assert.deepEqual(agent.comments.map(c => c.status), ['failed', 'done']);
  assert.equal(states.at(-1)?.session, 'ready');
  assert.equal(children.length, 2);
  assert.ok(await exits(children[0]), 'the failed adapter is still running');
  assert.equal(children[1].exitCode, null);
});

test('an adapter that exits during the start fails the comment, logs its exit and turns the session off', async t => {
  const { agent, states, warnings, children } = adapterAgent(t, { FAKE_ACP_EXIT: 'initialize' });
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'failed');
  // The reply is the error of whichever the agent sees first: the closed connection or the exit.
  assert.ok(agent.comments[0].reply);
  assert.ok(await exits(children[0]));
  assert.equal(states.at(-1)?.session, 'off');
  assert.match(warnings.join('\n'), /^Claude exited with code 1:/);
});

/** ACP config options from both adapters: only the model and the thought level belong in the panel. */
const OPTIONS = [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'opus', options: [{ value: 'opus', name: 'Opus 5.5' }, { value: 'sonnet', name: 'Sonnet 5.5' }] },
  { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }] },
];

/** Waits until `check` is true. */
async function waitFor(check) {
  while (!check()) await new Promise(resolve => setTimeout(resolve, 1));
}

test('OpenCode runs `opencode acp`, carries the system prompt in the prompt and skips Claude auto mode', async t => {
  const { agent, log } = adapterAgent(t);
  agent.setAgent('opencode');
  /** @type {any} */ (agent).adapterProcess = () => ({ command: process.execPath, args: [fakeAdapter], env: process.env });
  agent.add({ comment: 'Say hello.', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'done');
  const calls = log();
  assert.deepEqual(calls.map(c => c.method), ['initialize', 'session/new', 'session/prompt']);
  assert.equal(calls.find(c => c.method === 'session/new').params._meta, undefined);
  const prompt = calls.find(c => c.method === 'session/prompt').params.prompt;
  assert.deepEqual(prompt[0], { type: 'text', text: agent.systemPrompt, annotations: { audience: ['assistant'] } });
  assert.match(prompt[1].text, /Comment:\n"""\nSay hello\./);
});

test('the OpenCode backend runs `opencode acp`', t => {
  const { agent } = adapterAgent(t, { OPENCODE_EXECUTABLE: '/usr/bin/opencode' });
  agent.setAgent('opencode');
  assert.deepEqual(agent.adapterProcess(), { command: '/usr/bin/opencode', args: ['acp'], env: process.env });
});

test('model and reasoning options from the agent reach the panel state', async t => {
  const { agent } = adapterAgent(t, { FAKE_ACP_OPTIONS: JSON.stringify(OPTIONS) });
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.deepEqual(agent.state().options, [
    { id: 'model', name: 'Model', category: 'model', value: 'opus', options: OPTIONS[0].options },
    { id: 'effort', name: 'Effort', category: 'thought_level', value: 'medium', options: OPTIONS[1].options },
  ]);
  agent.onUpdate({ sessionId: agent.sessionId, update: { sessionUpdate: 'config_option_update', configOptions: [{ ...OPTIONS[1], currentValue: 'high' }] } });
  assert.equal(agent.state().options.find(o => o.id === 'effort')?.value, 'high');
});

test('saved model and reasoning are applied before the first prompt, in that order', async t => {
  const { agent, log, states } = adapterAgent(t, { FAKE_ACP_OPTIONS: JSON.stringify(OPTIONS) });
  agent.rememberConfigs([{ configId: 'effort', value: 'high' }, { configId: 'model', value: 'sonnet' }]);
  agent.add({ comment: 'Fix it.', page, quote: null, config: [{ configId: 'model', value: 'sonnet' }, { configId: 'effort', value: 'high' }] });
  await settle(agent);
  const calls = log();
  assert.deepEqual(calls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]), [['model', 'sonnet'], ['effort', 'high']]);
  assert.ok(calls.findIndex(c => c.method === 'session/prompt') > calls.findIndex(c => c.method === 'session/set_config_option'));
  assert.deepEqual(states.at(-1)?.options.map(o => [o.id, o.value]), [['model', 'sonnet'], ['effort', 'high']]);
});

test('a model change reaches the running session and updates the panel', async t => {
  const { agent, log } = adapterAgent(t, { FAKE_ACP_OPTIONS: JSON.stringify(OPTIONS) });
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  agent.setConfigOption({ configId: 'model', value: 'sonnet' });
  await waitFor(() => agent.applied.get('model') === 'sonnet');
  assert.deepEqual(log().filter(c => c.method === 'session/set_config_option').map(c => c.params), [{ sessionId: agent.sessionId, configId: 'model', value: 'sonnet' }]);
  assert.equal(agent.state().options.find(o => o.id === 'model')?.value, 'sonnet');
});

test('a rejected model choice is dropped and shown in the panel', async t => {
  const { agent, states } = adapterAgent(t, { FAKE_ACP_OPTIONS: JSON.stringify(OPTIONS), FAKE_ACP_FAIL: 'session/set_config_option' });
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  agent.setConfigOption({ configId: 'model', value: 'sonnet' });
  await waitFor(() => !!agent.configError);
  assert.match(agent.configError, /^model: session\/set_config_option failed/);
  assert.equal(agent.config.has('model'), false);
  assert.equal(states.at(-1)?.configError, agent.configError);
});

test('switching agent stops the session and clears its saved choices', async t => {
  const { agent, states, children } = adapterAgent(t);
  agent.rememberConfigs([{ configId: 'model', value: 'sonnet' }]);
  agent.add({ comment: 'First.', page, quote: null });
  await settle(agent);
  assert.equal(states.at(-1)?.agent, 'claude');
  assert.equal(children.length, 1);
  agent.setAgent('opencode');
  assert.equal(states.at(-1)?.agent, 'opencode');
  assert.equal(states.at(-1)?.session, 'off');
  assert.deepEqual(states.at(-1)?.options, []);
  assert.equal(agent.config.size, 0);
  assert.ok(await exits(children[0]));
  agent.setAgent('opencode');
  assert.equal(children.length, 1);
  /** @type {any} */ (agent).adapterProcess = () => ({ command: process.execPath, args: [fakeAdapter], env: process.env });
  agent.add({ comment: 'Second.', page, quote: null });
  await settle(agent);
  assert.equal(children.length, 2);
  assert.deepEqual(agent.comments.map(c => c.status), ['done', 'done']);
});

test('a prepared session and the first comment share one adapter', async t => {
  const { agent, children } = adapterAgent(t);
  const prepared = agent.ensureSession();
  agent.add({ comment: 'Fix it.', page, quote: null });
  await prepared;
  await settle(agent);
  assert.equal(children.length, 1);
});

test('restarting stops the adapter and starts a new session with the earlier comments left out', async t => {
  const { agent, states, children, log } = adapterAgent(t);
  agent.add({ comment: 'First.', page, quote: null });
  await settle(agent);
  assert.equal(children.length, 1);
  agent.restart();
  await waitFor(() => agent.sessionStatus === 'ready' && children.length === 2);
  assert.ok(await exits(children[0]), 'the old adapter is still running');
  assert.equal(states.at(-1)?.session, 'ready');
  assert.deepEqual(agent.comments.map(c => c.status), ['done']);
  agent.add({ comment: 'Second.', page, quote: null });
  await settle(agent);
  // The second comment runs in the restarted session.
  assert.equal(children.length, 2);
  assert.equal(log().filter(c => c.method === 'session/new').length, 2);
});

test('a restart leaves a running comment alone', async t => {
  const { agent, children } = adapterAgent(t);
  agent.add({ comment: 'First.', page, quote: null });
  await settle(agent);
  agent.current = /** @type {any} */ (agent.comments[0]);
  agent.restart();
  assert.equal(children.length, 1);
  assert.equal(agent.sessionStatus, 'ready');
  agent.current = null;
});

test('a retried comment runs again, with the reply it failed with cleared', async () => {
  const { agent, prompts } = stubbedAgent();
  const ensureSession = agent.ensureSession;
  let fail = true;
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    const request = /** @type {any} */ (agent.conn).agent.request;
    /** @type {any} */ (agent.conn).agent.request = async (/** @type {string} */ method, /** @type {any} */ params) => {
      if (method === 'session/prompt' && fail) {
        fail = false;
        throw new Error('Agent exited');
      }
      return request(method, params);
    };
    return sessionId;
  };
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.deepEqual([agent.comments[0].status, agent.comments[0].reply], ['failed', 'Agent exited']);
  agent.retry({ id: 1 });
  assert.deepEqual([agent.comments[0].status, agent.comments[0].reply], ['working', '']);
  await settle(agent);
  assert.equal(agent.comments[0].status, 'done');
  // The failed attempt never reached the adapter; the retry sends the comment's stored prompt.
  assert.equal(prompts.length, 1);
  assert.equal(/** @type {{ text: string }} */ (prompts[0][0]).text, agent.prompts.get(1));
});

test('a retry of a comment that did not fail does nothing', async () => {
  const { agent, prompts } = stubbedAgent();
  agent.add({ comment: 'Answered.', page, quote: null });
  await settle(agent);
  agent.retry({ id: 1 });
  await settle(agent);
  assert.equal(prompts.length, 1);
  assert.equal(agent.comments[0].status, 'done');
});

test('a retried comment waits for the comment that runs, so two runs never overlap', async () => {
  const { agent, prompts } = stubbedAgent();
  const ensureSession = agent.ensureSession;
  /** @type {'fail' | 'hold' | 'pass'} */
  let mode = 'fail';
  let held = false;
  /** @type {() => void} */
  let release = () => {};
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    /** @type {any} */ (agent.conn).agent.request = async (/** @type {string} */ method, /** @type {any} */ params) => {
      if (method !== 'session/prompt') return { stopReason: 'end_turn' };
      prompts.push(params.prompt);
      if (mode === 'fail') {
        mode = 'hold';
        throw new Error('Agent exited');
      }
      if (mode === 'hold') {
        held = true;
        await new Promise(resolve => (release = /** @type {any} */ (resolve)));
        mode = 'pass';
      }
      return { stopReason: 'end_turn' };
    };
    return sessionId;
  };
  agent.add({ comment: 'First.', page, quote: null });
  await settle(agent);
  agent.add({ comment: 'Second.', page, quote: null });
  await waitFor(() => held);
  agent.retry({ id: 1 });
  assert.deepEqual([agent.comments[0].status, agent.current?.id], ['queued', 2]);
  // A second press before the retry starts must not add a third run.
  agent.retry({ id: 1 });
  release();
  await settle(agent);
  assert.deepEqual(agent.comments.map(c => c.status), ['done', 'done']);
  assert.equal(prompts.length, 3);
});

test('a retried comment resumes the session that failed, so the earlier comments stay in context', async t => {
  const { agent, children, log } = adapterAgent(t, { FAKE_ACP_EXIT: 'session/prompt' });
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  await waitFor(() => !!agent.lost);
  const failed = /** @type {{ sessionId: string }} */ (agent.lost).sessionId;
  assert.equal(agent.comments[0].status, 'failed');
  delete process.env.FAKE_ACP_EXIT;
  agent.retry({ id: 1 });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'done');
  assert.equal(children.length, 2);
  assert.deepEqual(log().map(c => c.method), ['initialize', 'session/new', 'session/set_mode', 'session/prompt', 'initialize', 'session/new', 'session/set_mode', 'session/load', 'session/prompt']);
  assert.equal(log().find(c => c.method === 'session/load')?.params.sessionId, failed);
  assert.equal(agent.sessionId, failed);
});

test('a retry resumes the failed session over a session that answered nothing', async t => {
  const { agent, children, log } = adapterAgent(t, { FAKE_ACP_EXIT: 'session/prompt' });
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  await waitFor(() => !!agent.lost);
  const failed = /** @type {{ sessionId: string }} */ (agent.lost).sessionId;
  delete process.env.FAKE_ACP_EXIT;
  // Opening the panel starts a session before the reviewer presses Retry.
  await agent.ensureSession();
  assert.equal(children.length, 2);
  assert.notEqual(agent.sessionId, failed);
  agent.retry({ id: 1 });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'done');
  // The session the panel started is replaced, so no adapter is started for the retry.
  assert.equal(children.length, 2);
  assert.equal(log().find(c => c.method === 'session/load')?.params.sessionId, failed);
  assert.equal(agent.sessionId, failed);
});

test('a retry after switching agents starts a new session, since the other agent cannot resume it', async t => {
  const { agent, log } = adapterAgent(t, { FAKE_ACP_EXIT: 'session/prompt' });
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  delete process.env.FAKE_ACP_EXIT;
  agent.setAgent('opencode');
  /** @type {any} */ (agent).adapterProcess = () => ({ command: process.execPath, args: [fakeAdapter], env: process.env });
  agent.retry({ id: 1 });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'done');
  assert.equal(log().some(c => c.method === 'session/load'), false);
});

test('a finished comment commits the files it changed with a prefixed one-line summary', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'astro-agentic-editor-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  /** @param {string[]} args */
  const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git(['init', '--quiet']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(repo, 'page.astro'), 'old\n');
  git(['add', '.']);
  git(['commit', '--quiet', '-m', 'Initial']);

  const { agent } = adapterAgent(t, {}, repo);
  const ensureSession = agent.ensureSession.bind(agent);
  let edit = 'new\n';
  let reply = '';
  agent.ensureSession = async () => {
    const sessionId = await ensureSession();
    /** @type {any} */ (agent.conn).agent.request = async () => {
      if (edit) {
        writeFileSync(join(repo, 'page.astro'), edit);
        agent.fileChanged(join(repo, 'page.astro'));
      }
      /** @type {any} */ (agent.current).reply = reply;
      return { stopReason: 'end_turn' };
    };
    return sessionId;
  };

  const quote = { text: 'old', context: 'old', heading: 'Intro', source: 'src/pages/page.astro:1:1' };
  reply = 'Rewrote the intro in `page.astro`.';
  agent.add({ comment: 'Make the page new.\nAnd keep it short.', page, quote });
  await settle(agent);
  assert.equal(agent.comments[0].status, 'done');
  assert.equal(git(['log', '-1', '--format=%B']).trim(), '[agentic-edit] Rewrote the intro in `page.astro`.\n\nPage: /posts/hello/\n\nQuote: old');
  assert.equal(git(['status', '--porcelain']).trim(), '');

  // Without a reply, the subject falls back to the comment's first line, and the rest of the comment stays out of the message.
  edit = 'newer\n';
  reply = '';
  agent.add({ comment: 'Tidy the heading.\nWith more detail than a subject needs.', page, quote: null });
  await settle(agent);
  assert.equal(git(['log', '-1', '--format=%s']).trim(), '[agentic-edit] Tidy the heading.');
  assert.equal(git(['log', '-1', '--format=%B']).includes('more detail'), false);

  // A comment that changes no file makes no commit.
  edit = '';
  agent.add({ comment: 'Just a question.', page, quote: null });
  await settle(agent);
  assert.equal(git(['log', '--format=%s']).trim().split('\n').length, 3);
});
