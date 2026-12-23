import type {Kind} from './item.ts';

export type Combo = 'ctrl-v' | 'ctrl-shift-v' | 'shift-insert';

/**
 * Keys that paste into the focused app. Terminals use Ctrl+V for something
 * else. Shift+Insert works for text nearly everywhere, also in terminals
 * embedded in editors, where Ctrl+V does not. Pictures and files are pasted by
 * apps that only listen to Ctrl+V.
 */
export function pasteCombo(kind: Kind, categories: string | null, appId: string): Combo {
    const terminal = categories?.split(';').includes('TerminalEmulator') ||
        /(^|[.-])(terminal|console|ptyxis|kitty|alacritty|wezterm|foot|ghostty|konsole|xterm|tilix)([.-]|$)/i.test(appId);
    if (terminal)
        return 'ctrl-shift-v';
    return kind === 'image' || kind === 'files' ? 'ctrl-v' : 'shift-insert';
}
