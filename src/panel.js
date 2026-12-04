// @ts-check
/**
 * The panel's decisions that need no DOM: which comments call the reviewer back, which ones count as read, and where the panel goes.
 * @typedef {{ id: number, status: string, files: string[] }} Comment
 */

/** How close to the left or right edge of the window, in CSS pixels, the pointer docks the panel. */
export const DOCK_EDGE = 24;
/** How long, in milliseconds, a finished comment must have been on screen for Send's closing of the panel to count it as read. */
export const SEEN_AFTER = 2000;
/** How long, in milliseconds, a finished comment that did not fail stays on screen in the open panel before it counts as read and hides. */
export const HIDE_AFTER = 5000;

/** @param {Comment} c */
export const isFinished = c => c.status !== 'queued' && c.status !== 'working';

/**
 * Whether an unread comment needs the reviewer: it failed, it is waiting for the reviewer's choice, or it finished
 * without an edit, as an answer or a question back. The reloaded page shows the result of a comment that edited files.
 * @param {Comment} c
 * @param {Set<number>} read
 */
export const needsReviewer = (c, read) => !read.has(c.id) && (c.status === 'failed' || c.status === 'awaiting' || (c.status === 'done' && c.files.length === 0));

/**
 * Whether a state from the server opens the closed panel in this tab: Claude asks a new permission question for a comment
 * that this tab sent, or a comment that this tab sent needs the reviewer. Only one comment runs at a time, so a permission
 * question belongs to the comment that is working.
 * @param {{ permission: { id: number } | null }} previous the state before `next`
 * @param {{ comments: Comment[], permission: { id: number } | null }} next
 * @param {Set<number>} read
 * @param {Set<number>} mine the ids of the comments that this tab sent
 */
export function opensPanel(previous, next, read, mine) {
  const asks = next.permission !== null && next.permission.id !== previous.permission?.id;
  const working = next.comments.find(c => c.status === 'working');
  return (asks && !!working && mine.has(working.id)) || next.comments.some(c => mine.has(c.id) && needsReviewer(c, read));
}

/**
 * The ids of the comments that this tab sent. The server numbers a comment after the tab sends it, so each sent comment
 * names the first comment above `after` with the same text and page that an earlier sent comment does not name.
 * @param {{ comment: string, path: string, after: number }[]} sent in the order sent, each with the highest comment id the tab knew then
 * @param {{ id: number, comment: string, path: string }[]} comments the server's comments, in id order
 */
export function sentIds(sent, comments) {
  /** @type {Set<number>} */
  const ids = new Set();
  for (const s of sent) {
    const match = comments.find(c => c.id > s.after && !ids.has(c.id) && c.comment === s.comment && c.path === s.path);
    if (match) ids.add(match.id);
  }
  return ids;
}

/**
 * Notes when each listed finished comment is first on screen in the open panel, and calls `hide` with its id once it has
 * been on screen for `HIDE_AFTER`. A failure waits for the panel to close. A comment awaiting the reviewer's choice is
 * not noted: it clears when the reviewer's next comment starts. Closing the panel clears `shownAt`, which cancels the call.
 * @param {Comment[]} listed the comments that the open panel lists
 * @param {Map<number, number>} shownAt
 * @param {number} now
 * @param {(id: number) => void} hide
 */
export function noteShown(listed, shownAt, now, hide) {
  for (const c of listed) {
    if (!isFinished(c) || shownAt.has(c.id) || c.status === 'awaiting') continue;
    shownAt.set(c.id, now);
    if (c.status !== 'failed') setTimeout(() => shownAt.get(c.id) === now && hide(c.id), HIDE_AFTER);
  }
}

/**
 * The ids of the finished comments that closing the panel marks as read.
 * Closing by hand marks them all. Closing after Send skips a comment that was on screen for less than `SEEN_AFTER`.
 * A comment awaiting the reviewer's choice is left unread: only the reviewer's next comment answers it.
 * @param {Comment[]} comments
 * @param {Map<number, number>} shownAt when each finished comment was first on screen in the open panel
 * @param {number | null} sentAt when Send closed the panel, or null for a close by hand
 */
export function readOnClose(comments, shownAt, sentAt) {
  return comments
    .filter(c => isFinished(c) && c.status !== 'awaiting' && (sentAt === null || sentAt - (shownAt.get(c.id) ?? sentAt) >= SEEN_AFTER))
    .map(c => c.id);
}

/**
 * The side the panel docks to when the pointer drops it at `x`, or null.
 * @param {number} x
 * @param {number} width the window's width
 * @returns {'left' | 'right' | null}
 */
export function dockSide(x, width) {
  if (x <= DOCK_EDGE) return 'left';
  if (x >= width - DOCK_EDGE) return 'right';
  return null;
}

/**
 * The dev toolbar's placement, resolved as Astro resolves it: the placement saved in the toolbar's settings, else the config's `devToolbar.placement`.
 * An unknown placement gives bottom center, as it does for Astro's own windows.
 * @param {string | null} saved the toolbar's settings, as Astro stores them in localStorage
 * @param {string | undefined} configured the config's placement
 * @returns {string}
 */
export function toolbarPlacement(saved, configured) {
  let stored;
  try {
    stored = JSON.parse(saved ?? 'null')?.placement;
  } catch {
    stored = undefined;
  }
  const placement = stored ?? configured;
  return ['bottom-left', 'bottom-center', 'bottom-right'].includes(placement) ? placement : 'bottom-center';
}

/**
 * A free panel's position, moved inside the window. A panel larger than the window keeps its top-left corner in view.
 * @param {{ left: number, top: number }} position
 * @param {{ width: number, height: number }} panel
 * @param {{ width: number, height: number }} view
 */
export function clampPosition({ left, top }, panel, view) {
  return {
    left: Math.max(0, Math.min(left, view.width - panel.width)),
    top: Math.max(0, Math.min(top, view.height - panel.height)),
  };
}
