import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DOCK_EDGE, HIDE_AFTER, SEEN_AFTER, clampPosition, dockSide, needsReviewer, noteShown, opensPanel, readOnClose, sentIds, toolbarPlacement } from '../src/panel.js';

/** @param {number} id @param {string} status @param {string[]} [files] */
const comment = (id, status, files = []) => ({ id, status, files });

/** @param {number} id */
const permission = id => ({ id });

/** @param {number} id @param {string} text @param {string} [path] */
const listed = (id, text, path = '/') => ({ id, comment: text, path });

test('a new permission request for a comment this tab sent opens the panel; the same request again does not', () => {
  const read = new Set();
  const mine = new Set([1]);
  const comments = [comment(1, 'working')];
  assert.equal(opensPanel({ permission: null }, { comments, permission: permission(1) }, read, mine), true);
  assert.equal(opensPanel({ permission: permission(1) }, { comments, permission: permission(1) }, read, mine), false);
  assert.equal(opensPanel({ permission: permission(1) }, { comments, permission: permission(2) }, read, mine), true);
  assert.equal(opensPanel({ permission: permission(1) }, { comments, permission: null }, read, mine), false);
});

test('a permission request opens only the tab that sent the running comment, also after a reload', () => {
  const read = new Set();
  const comments = [comment(1, 'done', ['src/pages/index.astro']), comment(2, 'working')];
  // After a reload the tab has no permission request from before.
  const reloaded = { permission: null };
  assert.equal(opensPanel(reloaded, { comments, permission: permission(1) }, read, new Set([2])), true);
  assert.equal(opensPanel(reloaded, { comments, permission: permission(1) }, read, new Set([1])), false);
  assert.equal(opensPanel(reloaded, { comments, permission: permission(1) }, read, new Set()), false);
  // A request with no running comment opens no tab.
  assert.equal(opensPanel(reloaded, { comments: [comment(1, 'done')], permission: permission(1) }, new Set([1]), new Set([1])), false);
});

test('an unread comment this tab sent that needs the reviewer opens the panel', () => {
  const read = new Set([1]);
  const mine = new Set([1, 2, 3]);
  const before = { permission: null };
  assert.equal(opensPanel(before, { comments: [comment(1, 'done'), comment(2, 'failed')], permission: null }, read, mine), true);
  assert.equal(opensPanel(before, { comments: [comment(1, 'done'), comment(2, 'done', ['src/pages/index.astro'])], permission: null }, read, mine), false);
  assert.equal(opensPanel(before, { comments: [comment(1, 'failed'), comment(2, 'working'), comment(3, 'queued')], permission: null }, read, mine), false);
  assert.equal(opensPanel(before, { comments: [], permission: null }, read, mine), false);
});

test('a comment that another tab sent does not open the panel', () => {
  const before = { permission: null };
  const next = { comments: [comment(1, 'failed'), comment(2, 'done')], permission: null };
  assert.equal(opensPanel(before, next, new Set(), new Set()), false);
  assert.equal(opensPanel(before, next, new Set(), new Set([2])), true);
  // Another tab read the reply, so the tab that sent it does not open for it.
  assert.equal(opensPanel(before, next, new Set([2]), new Set([2])), false);
});

test('a sent comment is the first comment after the ones the tab knew with the same text and page', () => {
  const comments = [listed(1, 'Fix the typo'), listed(2, 'Fix the typo'), listed(3, 'Fix the typo', '/about/'), listed(4, 'Shorter')];
  assert.deepEqual([...sentIds([{ comment: 'Fix the typo', path: '/', after: 0 }], comments)], [1]);
  // A comment with the same text from before the tab sent its own is not the tab's.
  assert.deepEqual([...sentIds([{ comment: 'Fix the typo', path: '/', after: 1 }], comments)], [2]);
  assert.deepEqual([...sentIds([{ comment: 'Fix the typo', path: '/about/', after: 1 }], comments)], [3]);
  assert.deepEqual([...sentIds([{ comment: 'Longer', path: '/', after: 0 }], comments)], []);
});

test('the same text sent twice from one tab names two comments', () => {
  const comments = [listed(1, 'Again'), listed(2, 'Other tab'), listed(3, 'Again')];
  const sent = [{ comment: 'Again', path: '/', after: 0 }, { comment: 'Again', path: '/', after: 0 }];
  assert.deepEqual([...sentIds(sent, comments)], [1, 3]);
  // A sent comment that the server does not list yet names none.
  assert.deepEqual([...sentIds(sent, comments.slice(0, 2))], [1]);
});

test('a failure, an answer, a question back and an awaiting reply need the reviewer; an edit, a cancel and running work do not', () => {
  const read = new Set();
  assert.equal(needsReviewer(comment(1, 'failed'), read), true);
  assert.equal(needsReviewer(comment(2, 'done'), read), true);
  assert.equal(needsReviewer(comment(3, 'done', ['src/pages/index.astro']), read), false);
  assert.equal(needsReviewer(comment(4, 'cancelled'), read), false);
  assert.equal(needsReviewer(comment(5, 'working'), read), false);
  assert.equal(needsReviewer(comment(6, 'queued'), read), false);
  assert.equal(needsReviewer(comment(7, 'awaiting'), read), true);
});

test('a comment the reviewer has read needs nothing more', () => {
  assert.equal(needsReviewer(comment(1, 'failed'), new Set([1])), false);
  assert.equal(needsReviewer(comment(2, 'done'), new Set([2])), false);
  assert.equal(needsReviewer(comment(3, 'awaiting'), new Set([3])), false);
});

test('closing by hand marks every finished comment read but an awaiting one', () => {
  const comments = [comment(1, 'done'), comment(2, 'failed'), comment(3, 'cancelled'), comment(4, 'working'), comment(5, 'queued'), comment(6, 'awaiting')];
  assert.deepEqual(readOnClose(comments, new Map(), null), [1, 2, 3]);
});

test('closing after Send leaves unread a reply that was not on screen long enough', () => {
  const sentAt = 100_000;
  const comments = [comment(1, 'done'), comment(2, 'done'), comment(3, 'failed'), comment(4, 'working')];
  const shownAt = new Map([[1, sentAt - SEEN_AFTER], [2, sentAt - SEEN_AFTER + 1], [4, sentAt - 60_000]]);
  // 1 was on screen long enough, 2 arrived just before Send, and 3 was never on screen.
  assert.deepEqual(readOnClose(comments, shownAt, sentAt), [1]);
});

test('the open panel notes when each finished comment is first on screen', () => {
  const shownAt = new Map([[1, 500]]);
  const listed = [comment(1, 'done'), comment(2, 'failed'), comment(3, 'cancelled'), comment(4, 'working'), comment(5, 'queued')];
  noteShown(listed, shownAt, 1000, () => {});
  assert.deepEqual([...shownAt], [[1, 500], [2, 1000], [3, 1000]]);
});

test('a finished comment hides once it has been on screen in the open panel for HIDE_AFTER', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {number[]} */
  const hidden = [];
  const listed = [comment(1, 'done', ['src/pages/index.astro']), comment(2, 'done'), comment(3, 'cancelled'), comment(4, 'working')];
  noteShown(listed, new Map(), 0, id => hidden.push(id));
  t.mock.timers.tick(HIDE_AFTER - 1);
  assert.deepEqual(hidden, []);
  t.mock.timers.tick(1);
  assert.deepEqual(hidden, [1, 2, 3]);
});

test('a failure stays in the open panel until the panel closes', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {number[]} */
  const hidden = [];
  const shownAt = new Map();
  noteShown([comment(1, 'failed')], shownAt, 0, id => hidden.push(id));
  t.mock.timers.tick(HIDE_AFTER * 10);
  assert.deepEqual(hidden, []);
  // Closing still needs to know when the failure was first on screen.
  assert.deepEqual([...shownAt], [[1, 0]]);
});

test('a comment awaiting the reviewer stays in the open panel until the next comment starts', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {number[]} */
  const hidden = [];
  const shownAt = new Map();
  noteShown([comment(1, 'awaiting')], shownAt, 0, id => hidden.push(id));
  t.mock.timers.tick(HIDE_AFTER * 10);
  assert.deepEqual(hidden, []);
  assert.deepEqual([...shownAt], []);
});

test('closing the panel cancels the wait, and opening it again starts a new one', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {number[]} */
  const hidden = [];
  const shownAt = new Map();
  noteShown([comment(1, 'done')], shownAt, 0, id => hidden.push(id));
  t.mock.timers.tick(1000);
  // Closing clears the times. The panel opens again a second later.
  shownAt.clear();
  noteShown([comment(1, 'done')], shownAt, 1000, id => hidden.push(id));
  t.mock.timers.tick(HIDE_AFTER - 1000);
  assert.deepEqual(hidden, []);
  t.mock.timers.tick(1000);
  assert.deepEqual(hidden, [1]);
});

test('rendering the open panel again does not hide a comment twice', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {number[]} */
  const hidden = [];
  const shownAt = new Map();
  noteShown([comment(1, 'done')], shownAt, 0, id => hidden.push(id));
  noteShown([comment(1, 'done')], shownAt, 100, id => hidden.push(id));
  t.mock.timers.tick(HIDE_AFTER * 2);
  assert.deepEqual(hidden, [1]);
});

test('the pointer docks the panel at the left or right edge of the window', () => {
  assert.equal(dockSide(0, 1280), 'left');
  assert.equal(dockSide(DOCK_EDGE, 1280), 'left');
  assert.equal(dockSide(DOCK_EDGE + 1, 1280), null);
  assert.equal(dockSide(640, 1280), null);
  assert.equal(dockSide(1280 - DOCK_EDGE - 1, 1280), null);
  assert.equal(dockSide(1280 - DOCK_EDGE, 1280), 'right');
  assert.equal(dockSide(1279, 1280), 'right');
});

test('the toolbar placement comes from its saved settings, then from the config, then bottom center', () => {
  assert.equal(toolbarPlacement(null, undefined), 'bottom-center');
  assert.equal(toolbarPlacement(null, 'bottom-left'), 'bottom-left');
  assert.equal(toolbarPlacement('{"placement":"bottom-right"}', 'bottom-left'), 'bottom-right');
  assert.equal(toolbarPlacement('{"placement":"bottom-left"}', undefined), 'bottom-left');
  // Settings saved without a placement keep the config's.
  assert.equal(toolbarPlacement('{"verbose":true}', 'bottom-right'), 'bottom-right');
});

test('an unknown or unreadable toolbar placement falls back like Astro does', () => {
  // Astro ignores an unknown config placement.
  assert.equal(toolbarPlacement(null, 'top-left'), 'bottom-center');
  // Astro's windows reject an unknown saved placement and stay at bottom center.
  assert.equal(toolbarPlacement('{"placement":"top-left"}', 'bottom-right'), 'bottom-center');
  assert.equal(toolbarPlacement('not json', 'bottom-right'), 'bottom-right');
  assert.equal(toolbarPlacement('null', 'bottom-left'), 'bottom-left');
});

test('a panel position stays inside the window', () => {
  const panel = { width: 460, height: 300 };
  const view = { width: 1280, height: 800 };
  assert.deepEqual(clampPosition({ left: 100, top: 50 }, panel, view), { left: 100, top: 50 });
  assert.deepEqual(clampPosition({ left: -40, top: -10 }, panel, view), { left: 0, top: 0 });
  assert.deepEqual(clampPosition({ left: 1200, top: 700 }, panel, view), { left: 820, top: 500 });
  // A panel larger than the window keeps its top-left corner in view.
  assert.deepEqual(clampPosition({ left: 50, top: 50 }, { width: 460, height: 900 }, view), { left: 50, top: 0 });
});
