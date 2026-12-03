import assert from 'node:assert/strict';
import { test } from 'node:test';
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
