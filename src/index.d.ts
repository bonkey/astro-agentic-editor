import type { AstroIntegration } from 'astro';

export interface ClaudeCommentsOptions {
  /**
   * Text added to the end of Claude's system prompt, such as where the site's pages and posts live
   * or rules for edits.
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

/** Adds the Comment to Claude app to the dev toolbar of `astro dev`. Builds are unchanged. */
export function claudeComments(options?: ClaudeCommentsOptions): AstroIntegration;

export default claudeComments;
