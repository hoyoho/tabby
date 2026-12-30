import { ConfigProvider, Platform } from 'tabby-core'

/** @hidden */
export class TerminalConfigProvider extends ConfigProvider {
    defaults = {
        terminal: {
            // Windows only: run the ConPTY bundled with Tabby (from Windows
            // Terminal) instead of the one built into Windows.
            useBundledConPTY: true,
            /**
             * Local PTY host process model:
             * - 'in-process'  hosted directly in the main process (default on
             *                 Linux/macOS so Chromium utilityProcess never sets
             *                 PR_SET_NO_NEW_PRIVS on local shells)
             * - 'shared'      one utility helper process for all local sessions
             * - 'per-session' one utility helper process per session (default on
             *                 Windows so a native ConPTY crash/hang only takes
             *                 down that session, at ~50 MB per session)
             */
            ptyHostMode: 'in-process',
            environment: {},
            setComSpec: false,
            windowsRefreshEnvironment: true,
        },
    }

    platformDefaults = {
        [Platform.macOS]: {
            hotkeys: {
                'new-tab': [
                    '⌘-T',
                ],
            },
        },
        [Platform.Windows]: {
            // ConPTY teardown can natively crash the helper process; isolate each
            // session by default on Windows so one bad teardown can't close them all.
            terminal: {
                ptyHostMode: 'per-session',
            },
            hotkeys: {
                'new-tab': [
                    'Ctrl-Shift-T',
                ],
            },
        },
        [Platform.Linux]: {
            hotkeys: {
                'new-tab': [
                    'Ctrl-Shift-T',
                ],
            },
        },
    }
}
