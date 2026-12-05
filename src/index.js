// @ts-check
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/></svg>';

/** The ACP adapter's executable. Its package exports block the path, so it comes from the package's `bin`. */
function adapterPath() {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve('@agentclientprotocol/claude-agent-acp/package.json');
  /** @type {{ bin: Record<string, string> }} */
  const { bin } = require(manifest);
  return join(dirname(manifest), bin['claude-agent-acp']);
}

/**
 * Dev-only toolbar app: comment on the page, or on selected text, and a Claude Code session started over ACP applies the comment to the source.
 * `astro build` adds nothing, and the ACP code loads only when the dev server starts.
 * @param {import('./index.d.ts').ClaudeCommentsOptions} [options]
 * @returns {import('astro').AstroIntegration}
 */
export function claudeComments({ instructions, screenshot = 'none', agent = 'claude' } = {}) {
  /** @type {URL} */
  let root;
  // A restart re-imports the config and calls this function again, so the running agent lives on globalThis,
  // where the next server can stop it.
  const store = /** @type {{ claudeCommentsAgent?: import('./agent.js').CommentAgent }} */ (/** @type {unknown} */ (globalThis));
  return {
    name: 'astro-claude-comments',
    hooks: {
      'astro:config:setup': ({ command, config, addDevToolbarApp, updateConfig }) => {
        root = config.root;
        if (command !== 'dev') return;
        addDevToolbarApp({
          id: 'claude-comments',
          name: 'Comment to Claude',
          icon: ICON,
          entrypoint: fileURLToPath(new URL('./app.ts', import.meta.url)),
        });
        // Bundles the panel's screenshot library at startup. For a linked package, Vite would otherwise find it when the panel loads and reload the page.
        updateConfig({ vite: { optimizeDeps: { include: ['astro-claude-comments > modern-screenshot'] } } });
      },
      'astro:server:setup': async ({ server, toolbar, logger }) => {
        // Astro re-imports only the config file on a restart; the query loads the current agent code each time.
        /** @type {typeof import('./agent.js')} */
        const { CommentAgent } = await import(`./agent.js?t=${Date.now()}`);
        store.claudeCommentsAgent?.dispose();
        const current = new CommentAgent({
          root: fileURLToPath(root).replace(/\/$/, ''),
          adapter: adapterPath(),
          instructions,
          agent,
          logger,
          onChange: state => toolbar.send('claude-comments:state', state),
        });
        store.claudeCommentsAgent = current;
        // The dev server's watcher sees every edit, including one Claude makes with a shell command.
        server.watcher.on('all', (event, path) => {
          if (event === 'add' || event === 'change' || event === 'unlink') current.fileChanged(path);
        });
        toolbar.on('claude-comments:hello', data => {
          const hello = /** @type {{ agent?: import('./agent.js').AgentId, config?: import('./agent.js').ConfigChoice[] }} */ (data);
          if (hello.agent) current.setAgent(hello.agent);
          if (hello.config?.length) current.rememberConfigs(hello.config);
          toolbar.send('claude-comments:config', { screenshot });
          toolbar.send('claude-comments:state', current.state());
        });
        // Opening the panel starts the session, so the model and reasoning menus are ready before the first comment.
        toolbar.on('claude-comments:prepare', () => {
          void current.ensureSession().catch(error => logger.warn(`Could not start the agent: ${error instanceof Error ? error.message : String(error)}`));
        });
        toolbar.on('claude-comments:restart', () => current.restart());
        toolbar.on('claude-comments:choices', data => current.rememberConfigs(/** @type {import('./agent.js').ConfigChoice[]} */ (data).config ?? []));
        toolbar.on('claude-comments:agent', data => current.setAgent(/** @type {import('./agent.js').AgentId} */ (data).agent));
        toolbar.on('claude-comments:config-option', data => current.setConfigOption(/** @type {import('./agent.js').ConfigChoice} */ (data)));
        toolbar.on('claude-comments:add', data => current.add(/** @type {import('./agent.js').NewComment} */ (data)));
        toolbar.on('claude-comments:permission', data => current.answerPermission(/** @type {{ id: number, optionId: string | null }} */ (data)));
        toolbar.on('claude-comments:cancel', data => current.cancel(/** @type {{ id: number }} */ (data)));
        toolbar.on('claude-comments:retry', data => current.retry(/** @type {{ id: number }} */ (data)));
      },
      'astro:server:done': () => {
        store.claudeCommentsAgent?.dispose();
        delete store.claudeCommentsAgent;
      },
    },
  };
}

export default claudeComments;
