import type { AstroIntegration } from 'astro';

export interface AgenticEditorOptions {
  /**
   * Text added to the end of the agent's system prompt: rules for edits, or conventions the page resolver
   * cannot know, such as where data or images live.
   */
  instructions?: string;
  /**
   * The screenshot attached to each comment, until the reviewer picks another in the panel:
   * none, the visible area of the page, or the whole page in up to four viewport-height slices.
   * @default 'none'
   */
  screenshot?: 'none' | 'viewport' | 'page';
  /**
   * The ACP agent that applies comments. The panel can switch agents at any time; this sets the one it starts with.
   * @default 'claude'
   */
  agent?: 'claude' | 'opencode';
}

/** Adds the Agentic Editor app to the dev toolbar of `astro dev`. Builds are unchanged. */
export function agenticEditor(options?: AgenticEditorOptions): AstroIntegration;

export default agenticEditor;
