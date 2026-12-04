# astro-claude-comments

An [Astro](https://astro.build/) dev toolbar app. Comment on a page of your running dev site, with or without selected text, and a [Claude Code](https://code.claude.com/docs/en/overview) session edits the source while you watch the page reload.

![The Comment to Claude panel with a quoted passage and a draft comment](docs/panel.png)

## How it works

1. Open **Comment to Claude** in the dev toolbar. Text you selected on the page becomes the quote and stays highlighted. With nothing selected, the comment is about the whole page.
2. While the panel is open, selecting other text replaces the quote. The × on the quote drops it.
3. Pick a screenshot in the menu next to **Send**: **No screenshot**, **Visible area**, or **Whole page**. The choice lasts until you close the browser tab.
4. Press ⌘↩ (Ctrl+Enter) or **Send**. The comment goes to Claude Code over the [Agent Client Protocol](https://agentclientprotocol.com/) (ACP), with:
   - the page path and title
   - the quoted text, the paragraph around it and the heading above it
   - the template that rendered the quote, from the `data-astro-source-file` attribute that `astro dev` adds
   - for a comment without a quote, the section in view
   - the screenshot you picked, without the dev toolbar. A yellow outline marks the quote. A whole page goes as up to four slices, each one window high, and a longer page is cut after the fourth.
5. The panel closes. Claude edits the source and the dev server reloads the page. The panel opens again only when Claude needs you, and only in the browser tab that sent the comment: for a permission request, for an error, or for a reply to a comment that edited no file, such as the answer to a question. The reply to a comment that edited files waits in the panel, with the files it edited.

One Claude session starts with the first comment and lasts as long as the dev server. If it fails to start, the comment fails with the error and the next comment starts a new session. A failed comment shows the error and the cause that the adapter reports with it, such as the exit code and output of a `claude` that failed to start. Comments run one at a time, in the order you send them, and you can cancel a queued or running one. The × in the panel's header closes the panel, as the toolbar icon does. A finished comment hides 5 seconds after it appears in the open panel, docked or floating. A failed one stays until you close the panel, which hides the finished comments you have seen. **Show finished** brings them back. A draft survives a reload.

Every tab of the site lists every comment. If you close the tab that sent a comment, no tab opens for its result: open the panel in another tab to read it or to answer a permission request, which holds up the queue until you do.

Until you move it, the panel opens above the dev toolbar and follows the toolbar's **Placement** setting.
Drag the panel by its header to move it. Drop it with the pointer at the left or right edge of the window to dock it there at full height, and drag it away to undock it. The browser remembers where you left it. A docked panel stays open after you send a comment and after a reload.

**Show details** adds the session's progress: whether Claude is running, the tool it is using, and the last output of the ACP adapter after an error.

`astro build` is unchanged. The integration adds the app only in `astro dev`.

## Requirements

- Astro 7 and Node.js 22 or later.
- Claude Code 2.1.328 or later, installed and signed in. The integration runs `claude` from your `PATH`. Set `CLAUDE_CODE_EXECUTABLE` to use another binary.
- [Auto mode](https://code.claude.com/docs/en/permission-modes#eliminate-prompts-with-auto-mode) available to your account. If a `disableAutoMode` setting turns it off, every comment fails with "Mode auto is not available in this session". With a model that doesn't support auto mode, the session falls back to `acceptEdits` mode, which asks before most commands.

Tested with Astro 7.4.14 and Claude Code 2.1.335 on macOS.

## Install

Install the package from GitHub:

```bash
bun add -d github:bonkey/astro-claude-comments
```

```bash
npm install -D github:bonkey/astro-claude-comments
```

Add the integration to `astro.config.mjs`:

```js
import { defineConfig } from 'astro/config';
import claudeComments from 'astro-claude-comments';

export default defineConfig({
  integrations: [
    claudeComments({
      instructions: 'Posts are in src/content/posts/. Keep British spelling.',
    }),
  ],
});
```

Run `astro dev` and click the speech bubble in the dev toolbar.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `instructions` | none | Text added to the end of Claude's system prompt. Say where your pages, posts and templates live, and give any rules for edits. |
| `screenshot` | `'none'` | The screenshot the panel attaches until you pick another: `'none'`, `'viewport'` for the visible area, or `'page'` for the whole page. |

## Before you use it

- **It runs your own Claude Code.** The session uses your account and loads your settings: `CLAUDE.md`, hooks, MCP servers, plugins and permission rules. If your setup starts every session with its own routine, tell this session to skip it in `instructions`.
- **Claude acts without asking.** The session runs in Claude Code's [auto mode](https://code.claude.com/docs/en/permission-modes): a classifier reviews tool calls in place of a permission prompt and blocks the ones it judges risky. Claude edits files and runs commands, such as `git status`, without asking you. When Claude does ask for permission, the panel shows the request and its options.
- **Anyone who can open the dev site can send comments.** Comments reach the dev server over its WebSocket, and Claude acts on them without asking. Don't run `astro dev --host` on a network you don't trust.
- **Two sessions can edit one file.** If Claude Code also works on the project in a terminal, the two sessions' edits can collide. The panel lists any file that changes while a comment runs as an edit of that comment, whoever changed it.
- **Screenshots go to Anthropic.** Like the comment text, a screenshot is sent to Claude and stays in the session's history, including Claude Code's transcript on disk. Every later comment in the session carries it as context.
- **A screenshot is drawn from the page's HTML, not copied from the screen.** Cross-origin iframes, such as video embeds, come out blank, and images from other sites can be missing.

## How it is built

[`src/index.js`](src/index.js) registers the toolbar app with [Astro's dev toolbar API](https://docs.astro.build/en/reference/dev-toolbar-app-reference/). [`src/app.ts`](src/app.ts) is the panel in the browser, and takes screenshots with [modern-screenshot](https://github.com/qq15725/modern-screenshot). [`src/agent.js`](src/agent.js) starts [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp), the ACP adapter for Claude Code, and keeps the session and the comment queue on the dev server.

## License

[MIT](LICENSE)
