import { defineState } from '@minimax/mcode-plugin-extension';

/**
 * Two snapshots the extension shows:
 *  - clients: the account quota of every coding-agent client installed here
 *  - quota:   the local Runtime usage per Agent of this MiniMax Code install
 *
 * The clients payload retains the visible quota results while providers refresh.
 * The quota payload holds the most recent local-usage response.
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
