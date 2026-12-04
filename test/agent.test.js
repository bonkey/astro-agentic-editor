import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { RequestError } from '@agentclientprotocol/sdk';
import { CommentAgent } from '../src/agent.js';

/** An agent whose session is a stub that records each `session/prompt` and answers it at once. */
function stubbedAgent() {
  /** @type {any[]} */
  const prompts = [];
  const agent = new CommentAgent({
    root: '/site',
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

test('a failed comment shows the error, with the adapter output apart from it', async () => {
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
  assert.equal(agent.comments[0].status, 'failed');
  assert.equal(agent.comments[0].reply, 'Claude exited');
  assert.deepEqual(agent.comments[0].log, ['line 2', 'line 3', 'line 4', 'line 5', 'line 6']);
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
  agent.stderrTail = ['[session/create] phase=settings', 'claude auth status failed: Command failed'];
  agent.add({ comment: 'Fix it.', page, quote: null });
  await settle(agent);
  assert.equal(agent.comments[0].reply, 'Internal error: Claude Code process exited with code 1. stderr: Warning: proxy unset Error: Not logged in at main (cli.js:1:1)');
  assert.deepEqual(agent.comments[0].log, ['[session/create] phase=settings', 'claude auth status failed: Command failed']);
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

/**
 * An ACP adapter that answers every request at once. `FAKE_ACP_FAIL` names a request it answers with an error,
 * `FAKE_ACP_EXIT` one at which it exits with code 1. `FAKE_ACP_ERROR`, in JSON, replaces the error it answers with.
 * It lives outside `test/`, where `node --test` would run it.
 */
const FAKE_ADAPTER = `
import { createInterface } from 'node:readline';
const results = {
  initialize: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
  'session/new': { sessionId: 'fake-session' },
  'session/prompt': { stopReason: 'end_turn' },
};
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  console.error('got ' + method);
  if (method === process.env.FAKE_ACP_EXIT) process.exit(1);
  if (method === process.env.FAKE_ACP_FAIL) send({ id, error: process.env.FAKE_ACP_ERROR ? JSON.parse(process.env.FAKE_ACP_ERROR) : { code: -32603, message: method + ' failed' } });
  else send({ id, result: results[method] ?? {} });
});
`;
const fakeDir = mkdtempSync(join(tmpdir(), 'astro-claude-comments-'));
const fakeAdapter = join(fakeDir, 'adapter.mjs');
writeFileSync(fakeAdapter, FAKE_ADAPTER);
after(() => rmSync(fakeDir, { recursive: true, force: true }));

/**
 * An agent that starts the fake adapter, with `env` set while the test runs.
 * Returns the states sent to the panel, the logged warnings and every adapter process the agent started.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, string>} env
 */
function adapterAgent(t, env = {}) {
  /** @type {import('../src/agent.js').PanelState[]} */
  const states = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {import('node:child_process').ChildProcess[]} */
  const children = [];
  const agent = new CommentAgent({
    root: fakeDir,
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
  const saved = Object.fromEntries(['FAKE_ACP_FAIL', 'FAKE_ACP_EXIT', 'FAKE_ACP_ERROR'].map(k => [k, process.env[k]]));
  setEnv(env);
  t.after(() => {
    agent.dispose();
    for (const c of children) c.kill();
    setEnv(saved);
  });
  return { agent, states, warnings, children };
}

/** @param {Record<string, string | undefined>} env */
function setEnv(env) {
  for (const key of ['FAKE_ACP_FAIL', 'FAKE_ACP_EXIT', 'FAKE_ACP_ERROR']) {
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
