import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markdown } from '../src/markdown.js';

test('paragraphs keep their text and separate on a blank line', () => {
  assert.equal(markdown('One sentence.\nStill the same paragraph.\n\nAnother paragraph.'), '<p>One sentence. Still the same paragraph.</p><p>Another paragraph.</p>');
});

test('bold, italics, strikethrough and code spans are formatted', () => {
  assert.equal(markdown('**bold** and *italics* and _emphasis_ and ~~gone~~'), '<p><strong>bold</strong> and <em>italics</em> and <em>emphasis</em> and <del>gone</del></p>');
  assert.equal(markdown('Run `npm test` now.'), '<p>Run <code>npm test</code> now.</p>');
});

test('markdown inside a code span stays as written', () => {
  assert.equal(markdown('`**not bold**`'), '<p><code>**not bold**</code></p>');
});

test('a link becomes an anchor, and an unsafe scheme stays text', () => {
  assert.equal(markdown('[the docs](https://example.com/a_(b))'), '<p><a href="https://example.com/a_(b)" target="_blank" rel="noreferrer">the docs</a></p>');
  assert.equal(markdown('[click](javascript:alert(1))'), '<p>[click](javascript:alert(1))</p>');
});

test('raw HTML in a reply is text', () => {
  assert.equal(markdown('<img src=x onerror="alert(1)"> & <b>bold</b>'), '<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &lt;b&gt;bold&lt;/b&gt;</p>');
});

test('a fenced block is one escaped code block', () => {
  assert.equal(markdown('```js\nconst a = 1 < 2;\n```'), '<pre><code>const a = 1 &lt; 2;</code></pre>');
});

test('a list renders each item and a nested list inside it', () => {
  assert.equal(markdown('- one\n- two'), '<ul><li>one</li><li>two</li></ul>');
  assert.equal(markdown('1. one\n2. two'), '<ol><li>one</li><li>two</li></ol>');
  assert.equal(markdown('- one\n  - detail\n- two'), '<ul><li>one<ul><li>detail</li></ul></li><li>two</li></ul>');
});

test('a list item takes the lines that continue it', () => {
  assert.equal(markdown('- one\n  more of one\n- two'), '<ul><li>one more of one</li><li>two</li></ul>');
});

test('headings, rules and quotes become blocks', () => {
  assert.equal(markdown('## A title'), '<p class="md-heading">A title</p>');
  assert.equal(markdown('---'), '<hr>');
  assert.equal(markdown('> quoted **text**\n> still quoted'), '<blockquote><p>quoted <strong>text</strong> still quoted</p></blockquote>');
});

test('empty text makes no markup', () => {
  assert.equal(markdown(''), '');
  assert.equal(markdown('  \n\n'), '');
});
