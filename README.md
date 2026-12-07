# astro-agentic-editor

An [Astro](https://astro.build/) dev toolbar app. Comment on a page of your running dev site, with or without selected text, and a Claude Code or [OpenCode](https://opencode.ai/) session edits the source while you watch the page reload. Both run as [Agent Client Protocol](https://agentclientprotocol.com/) (ACP) agents, and you can switch between them in the panel.

![The panel with a quoted passage and a draft comment](docs/panel.png)

## How it works

1. Open **Agentic Editor** in the dev toolbar. The panel's header names the agent it sends to. Text you selected on the page becomes the quote and stays highlighted. With nothing selected, the comment is about the whole page.
2. While the panel is open, selecting other text replaces the quote. The × on the quote drops it.
3. Pick a screenshot in the menu next to **Send**: **No screenshot**, **Visible area**, or **Whole page**. The choice lasts until you close the browser tab.
4. In the row under the textarea, pick **Agent** (Claude or OpenCode), **Model** and **Reasoning**, the model's effort level. Opening the panel starts the selected agent so its menus fill; the model and reasoning choices apply from the next comment on. Each agent keeps its own choices in this browser, and switching agents stops the old session.
5. Press ⌘↩ (Ctrl+Enter) or **Send**. The comment goes to the selected agent over ACP, with:
   - the page path, its full URL, and the title
   - the route pattern and its params, the Astro route file that renders the page, and the content file when the page comes from a content collection
   - the page's headings in order, and, for a comment without a quote, the section in view and its source
   - the quoted text, the paragraph around it, the heading above it and the template that rendered the quote, from the `data-astro-source-file` attribute that `astro dev` adds
   - the screenshot you picked, without the dev toolbar. A yellow outline marks the quote. A whole page goes as up to four slices, each one window high, and a longer page is cut after the fourth.
6. The panel closes. The agent edits the source, the plugin commits those files in one `[agentic-edit]` commit that summarises the agent's reply, and the dev server reloads the page. The panel opens again only when the agent needs you, and only in the browser tab that sent the comment: for a permission request, for an error, or for a reply to a comment that edited no file, such as the answer to a question. The reply to a comment that edited files waits in the panel, with the files it edited. A reply that asks you to choose between options waits as **awaiting response**, and the next comment you send answers it.

Opening the panel starts one session, which lasts as long as the dev server and serves every comment sent to that agent. **Restart** in the panel's header starts a new session without the earlier comments, so the agent starts with a fresh context. If it fails to start, the comment fails with the error and the next comment starts a new session. A failed comment shows the error and the cause that the adapter reports with it, such as the exit code and output of a `claude` that failed to start. **Retry** on a failed comment sends it again. It waits for the comment that runs rather than starting a second one, and it resumes the session that failed, so the agent keeps the earlier comments' context. A session that has answered another comment since the failure is the newer one, and the retry runs in it. Comments run one at a time, in the order you send them, and you can cancel a queued or running one. The × in the panel's header closes the panel, as the toolbar icon does. A finished comment hides 5 seconds after it appears in the open panel, docked or floating. A reply awaiting your choice stays until you send the next comment. A failed one stays until you close the panel, which hides the finished comments you have seen. **Show finished** brings them back. A draft survives a reload.

Every tab of the site lists every comment. If you close the tab that sent a comment, no tab opens for its result: open the panel in another tab to read it or to answer a permission request, which holds up the queue until you do.

Until you move it, the panel opens above the dev toolbar and follows the toolbar's **Placement** setting.
Drag the panel by its header to move it. Drop it with the pointer at the left or right edge of the window to dock it there at full height, and drag it away to undock it. The browser remembers where you left it. A docked panel stays open after you send a comment and after a reload.

The panel shows the session's progress: whether the agent is running and the tool it is using. A reply is formatted as Markdown: headings, lists, quotes, code blocks, inline code, emphasis, links and struck text. Raw HTML in a reply stays text.

`astro build` is unchanged. The integration adds the app only in `astro dev`.

## Requirements

- Astro 7 and Node.js 22 or later.
- For the Claude agent: Claude Code 2.1.328 or later, installed and signed in. The integration runs `claude` from your `PATH`. Set `CLAUDE_CODE_EXECUTABLE` to use another binary.
- For the OpenCode agent: OpenCode installed and signed in (`opencode auth login`). The integration runs `opencode acp` from your `PATH`. Set `OPENCODE_EXECUTABLE` to use another binary.
- [Auto mode](https://code.claude.com/docs/en/permission-modes#eliminate-prompts-with-auto-mode) available to your account when you use Claude. If a `disableAutoMode` setting turns it off, every comment fails with "Mode auto is not available in this session". With a model that doesn't support auto mode, the session falls back to `acceptEdits` mode, which asks before most commands.

Tested with Astro 7.4.14, Claude Code 2.1.335 and OpenCode 2.3.2 on macOS.

## Install

Install the package from GitHub:

```bash
bun add -d github:bonkey/astro-agentic-editor
```

```bash
npm install -D github:bonkey/astro-agentic-editor
```

Add the integration to `astro.config.mjs`:

```js
import { defineConfig } from 'astro/config';
import agenticEditor from 'astro-agentic-editor';

export default defineConfig({
  integrations: [
    agenticEditor({
      instructions: 'Posts are in src/content/posts/. Keep British spelling.',
    }),
  ],
});
```

Run `astro dev` and click the speech bubble in the dev toolbar.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `instructions` | none | Text added to the end of the agent's system prompt. Give any rules for edits. The integration resolves the page's Astro file and content entry itself; use this to name conventions, such as where data or images live. |
| `screenshot` | `'none'` | The screenshot the panel attaches until you pick another: `'none'`, `'viewport'` for the visible area, or `'page'` for the whole page. |
| `agent` | `'claude'` | The agent the panel starts with: `'claude'` or `'opencode'`. The panel can switch at any time. |

## Before you use it

- **It runs your own agent.** The session uses your account and loads your settings. Claude loads `CLAUDE.md`, hooks, MCP servers, plugins and permission rules; OpenCode loads its own configuration, `AGENTS.md`, MCP servers and permissions. If your setup starts every session with its own routine, tell this session to skip it in `instructions`.
- **The agent acts without much asking.** Claude runs in its [auto mode](https://code.claude.com/docs/en/permission-modes): a classifier reviews tool calls in place of a permission prompt and blocks the ones it judges risky. Claude edits files and runs commands, such as `git status`, without asking you. OpenCode follows the permissions in its own configuration. When either asks for permission, the panel shows the request and its options.
- **Anyone who can open the dev site can send comments.** Comments reach the dev server over its WebSocket, and the agent acts on them without asking. Don't run `astro dev --host` on a network you don't trust.
- **Two sessions can edit one file.** If the same agent also works on the project in a terminal, the two sessions' edits can collide. The panel lists any file that changes while a comment runs as an edit of that comment, whoever changed it.
- **Each comment commits its edits.** When a comment changes files, the plugin commits those files in one `[agentic-edit]` commit whose subject is a one-line summary of the agent's reply, with the page and quote below it. It does not push. A comment that only answers a question, a failed comment and a cancelled one commit nothing; a project that is not a git repository gets no commits. Git hooks and signing run as your configuration says, and a change from another session while the comment runs is committed with it.
- **Screenshots go to the model provider.** Like the comment text and the page's source paths, a screenshot is sent to the selected agent and stays in the session's history, including the agent's transcript on disk. Every later comment in the session carries it as context.
- **A screenshot is drawn from the page's HTML, not copied from the screen.** Cross-origin iframes, such as video embeds, come out blank, and images from other sites can be missing.

## How it is built

[`src/index.js`](src/index.js) registers the toolbar app with [Astro's dev toolbar API](https://docs.astro.build/en/reference/dev-toolbar-app-reference/). [`src/app.ts`](src/app.ts) is the panel in the browser, and takes screenshots with [modern-screenshot](https://github.com/qq15725/modern-screenshot). [`src/markdown.js`](src/markdown.js) turns a reply's Markdown into the panel's HTML. [`src/source.js`](src/source.js) resolves a page URL to its route, page file and content entry, so the agent starts from the source instead of searching the project. [`src/agent.js`](src/agent.js) starts [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) or `opencode acp`, keeps the session and the comment queue on the dev server, commits each comment's edits, and exposes each agent's model and reasoning options to the panel.

## License

[MIT](LICENSE)
