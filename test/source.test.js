import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { pageSources } from '../src/source.js';

/** A project with the files each test needs, removed after the test. */
function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'astro-agentic-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path, text = '') => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  return { root, write };
}

test('a static page names its Astro file', t => {
  const { root, write } = project(t);
  write('src/pages/index.astro');
  write('src/pages/about.astro');
  assert.deepEqual(pageSources({ root, pathname: '/' }), { route: '/', pageFile: 'src/pages/index.astro' });
  assert.deepEqual(pageSources({ root, pathname: '/about/' }), { route: '/about/', pageFile: 'src/pages/about.astro' });
});

test('a dynamic route names its pattern, params and content entry', t => {
  const { root, write } = project(t);
  write('src/pages/posts/[slug].astro');
  write('src/content/posts/hello.md');
  assert.deepEqual(pageSources({ root, pathname: '/posts/hello/' }), {
    route: '/posts/[slug]/',
    params: { slug: 'hello' },
    pageFile: 'src/pages/posts/[slug].astro',
    contentFiles: ['src/content/posts/hello.md'],
  });
});

test('a rest route captures the remaining path', t => {
  const { root, write } = project(t);
  write('src/pages/posts/[...slug].astro');
  write('src/content/posts/2024/hello.md');
  assert.deepEqual(pageSources({ root, pathname: '/posts/2024/hello/' }), {
    route: '/posts/[...slug]/',
    params: { slug: '2024/hello' },
    pageFile: 'src/pages/posts/[...slug].astro',
    contentFiles: ['src/content/posts/2024/hello.md'],
  });
});

test('the site base and an index.html suffix are not part of the route', t => {
  const { root, write } = project(t);
  write('src/pages/about.astro');
  assert.deepEqual(pageSources({ root, base: '/docs', pathname: '/docs/about/' }), { route: '/about/', pageFile: 'src/pages/about.astro' });
  assert.deepEqual(pageSources({ root, pathname: '/about/index.html' }), { route: '/about/', pageFile: 'src/pages/about.astro' });
});

test('a content entry can override its slug and title', t => {
  const { root, write } = project(t);
  write('src/pages/posts/[slug].astro');
  write('src/content/posts/welcome.md', '---\nslug: hello\ntitle: Welcome aboard\n---\n');
  assert.deepEqual(pageSources({ root, pathname: '/posts/hello/' }).contentFiles, ['src/content/posts/welcome.md']);
  assert.deepEqual(
    pageSources({ root, pathname: '/posts/other/', title: 'Welcome aboard · Site' }).contentFiles,
    ['src/content/posts/welcome.md'],
  );
});

test('a content index entry stands for its directory', t => {
  const { root, write } = project(t);
  write('src/content/pages/about/index.md');
  assert.deepEqual(pageSources({ root, pathname: '/about/' }).contentFiles, ['src/content/pages/about/index.md']);
  write('src/content/posts/index.md');
  assert.deepEqual(pageSources({ root, pathname: '/posts/' }).contentFiles, ['src/content/posts/index.md']);
});

test('content collections win over a same-named Markdown file elsewhere', t => {
  const { root, write } = project(t);
  write('src/pages/posts/[slug].astro');
  write('src/content/posts/hello.md');
  write('src/data/posts/hello.md');
  assert.deepEqual(pageSources({ root, pathname: '/posts/hello/' }).contentFiles, ['src/content/posts/hello.md']);
});

test('a content loader outside src/content still matches its path', t => {
  const { root, write } = project(t);
  write('src/pages/posts/[slug].astro');
  write('src/data/posts/hello.md');
  assert.deepEqual(pageSources({ root, pathname: '/posts/hello/' }).contentFiles, ['src/data/posts/hello.md']);
});

test('a note with the same basename is not the page source', t => {
  const { root, write } = project(t);
  write('src/pages/about.astro');
  write('src/notes/about.md');
  assert.deepEqual(pageSources({ root, pathname: '/about/' }), { route: '/about/', pageFile: 'src/pages/about.astro' });
});

test('Markdoc and MDX entries are content files', t => {
  const { root, write } = project(t);
  write('src/pages/docs/[slug].astro');
  write('src/content/docs/hello.mdoc');
  write('src/content/posts/welcome.mdx');
  assert.deepEqual(pageSources({ root, pathname: '/docs/hello/' }).contentFiles, ['src/content/docs/hello.mdoc']);
  assert.deepEqual(pageSources({ root, pathname: '/posts/welcome/' }).contentFiles, ['src/content/posts/welcome.mdx']);
});

test('a Markdown page is a page file, not a content entry', t => {
  const { root, write } = project(t);
  write('src/pages/about.md');
  assert.deepEqual(pageSources({ root, pathname: '/about/' }), { route: '/about/', pageFile: 'src/pages/about.md' });
});

test('a path with no source returns no sources', t => {
  const { root } = project(t);
  assert.deepEqual(pageSources({ root, pathname: '/missing/' }), {});
  assert.deepEqual(pageSources({ root, pathname: 'relative' }), {});
});

test('an unusual page path fails open', t => {
  const { root } = project(t);
  assert.deepEqual(pageSources({ root, pathname: '/%E0%A4%A/' }), {});
});
