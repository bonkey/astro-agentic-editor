import type { AstroIntegration } from 'astro';

export interface ClaudeCommentsOptions {
  /**
   * Text added to the end of Claude's system prompt, such as where the site's pages and posts live
   * or rules for edits.
   */
  instructions?: string;
}

/** Adds the Comment to Claude app to the dev toolbar of `astro dev`. Builds are unchanged. */
export function claudeComments(options?: ClaudeCommentsOptions): AstroIntegration;

export default claudeComments;
