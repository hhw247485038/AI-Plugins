import { defineState } from '@minimax/mcode-plugin-extension';

/**
 * Two snapshots the extension shows:
 *  - clients: the account quota of every coding-agent client installed here
 *  - quota:   the local Runtime usage per Agent of this MiniMax Code install
 *
 * A payload is the JSON text the package's own MCP server returned, kept verbatim
 * so the band, the pane and the Mini App dashboard always show the same numbers.
 */
export const state = defineState({
  clients: {
    default: {
      status: 'empty',
      reason: '',
      payload: '',
      updatedAt: '',
    },
  },
  quota: {
    default: {
      status: 'empty',
      reason: '',
      payload: '',
      updatedAt: '',
    },
  },
});

declare module '@minimax/mcode-plugin-extension' {
  interface ExtensionStateRegistry {
    readonly spec: typeof state.spec;
  }
}
