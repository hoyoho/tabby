import * as fs from 'mz/fs'
import * as fsSync from 'fs'
import * as os from 'os'
import { Injector, NgZone } from '@angular/core'
import { HostAppService, ConfigService, WIN_BUILD_BUNDLED_CONPTY_SUPPORTED, isWindowsBuild, Platform, BootstrapData, BOOTSTRAP_DATA, LogService } from 'tabby-core'
import { BaseSession } from 'tabby-terminal'
import { SessionOptions, ChildProcess, PTYInterface, PTYProxy } from './api'
import { getEnvironment, substituteEnv } from './environment'

const windowsDirectoryRegex = /([a-zA-Z]:\\[^\x00-\x1f\x7f:\[\]\?\"\<\>\|]+)/mi
const msysPathRegex = /^\/(?:cygdrive\/)?([a-zA-Z])(?:\/(.*))?$/

/**
 * Git Bash / MSYS / Cygwin hand out POSIX-style drive paths — `/c/Users/me`
 * or `/cygdrive/c/Users/me` — in `HOME` and in profile `cwd` settings. Windows
 * APIs (and a PTY's cwd) need the native `C:\Users\me` form, so translate
 * before validating: otherwise a perfectly valid directory is dropped by the
 * existence check and the shell starts in the wrong place. Anything that is
 * not a drive-rooted MSYS path (e.g. a WSL Linux path) is returned untouched.
 */
function msysToWindowsPath (path: string): string {
    const match = msysPathRegex.exec(path)
    if (!match) {
        return path
    }
    // The trailing segment is optional (`/c` is a valid drive root), and TS
    // types an unmatched capture as `string`, so test it by value.
    const rest = match[2] ? match[2].replace(/\//g, '\\') : ''
    return `${match[1].toUpperCase()}:\\${rest}`
}

function mergeEnv (...envs) {
    const result = {}
    const keyMap = {}
    for (const env of envs) {
        for (const [key, value] of Object.entries(env)) {
            const lookup = key.toLowerCase()
            keyMap[lookup] ??= key
            result[keyMap[lookup]] = value
        }
    }
    return result
}

/** @hidden */
export class Session extends BaseSession {
    private pty: PTYProxy|null = null
    private ptyClosed = false
    private pauseAfterExit = false
    private destroying = false
    private guessedCWD: string|null = null
    private initialCWD: string|null = null
    private isWSL = false
    private exitWaiter: (() => void)|null = null
    private config: ConfigService
    private hostApp: HostAppService
    private bootstrapData: BootstrapData
    private ptyInterface: PTYInterface
    private zone: NgZone

    /**
     * When set, destroy() tears down this session's listeners/state but keeps
     * the underlying PTY alive in the main process. Used when a workspace is
     * moved to a new window: the new window re-attaches the same PTY by its id
     * via `restoreFromPTYID`, so the shell (and any running job) must not be
     * killed on the way out.
     */
    keepPTYAlive = false

    constructor (
        injector: Injector,
    ) {
        super(injector.get(LogService).create('local'))
        this.config = injector.get(ConfigService)
        this.hostApp = injector.get(HostAppService)
        this.ptyInterface = injector.get(PTYInterface)
        this.bootstrapData = injector.get(BOOTSTRAP_DATA)
        this.zone = injector.get(NgZone)
    }

    async start (options: SessionOptions): Promise<void> {
        let pty: PTYProxy|null = null

        if (options.restoreFromPTYID) {
            pty = await this.ptyInterface.restore(options.restoreFromPTYID)
            options.restoreFromPTYID = null
            if (this.destroying) {
                if (pty) {
                    if (!this.keepPTYAlive) {
                        pty.kill()
                    }
                    pty.unsubscribeAll()
                }
                return
            }
        }

        if (!pty) {
            const baseEnv = getEnvironment(
                this.hostApp.platform === Platform.Windows && this.config.store.terminal.windowsRefreshEnvironment,
            )

            let env = mergeEnv(
                baseEnv,
                {
                    COLORTERM: 'truecolor',
                    TERM: 'xterm-256color',
                    TERM_PROGRAM: 'Tabby',
                },
                substituteEnv(options.env),
                this.config.store.terminal.environment || {},
            )

            if (this.hostApp.platform === Platform.Windows && this.config.store.terminal.setComSpec) {
                env = mergeEnv(env, { COMSPEC: this.bootstrapData.executable })
            }

            delete env['']

            if (this.hostApp.platform === Platform.macOS && !process.env.LC_ALL) {
                const locale = process.env.LC_CTYPE ?? 'en_US.UTF-8'
                Object.assign(env, {
                    LANG: locale,
                    LC_ALL: locale,
                    LC_MESSAGES: locale,
                    LC_NUMERIC: locale,
                    LC_COLLATE: locale,
                    LC_MONETARY: locale,
                })
            }

            // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
            let cwd = options.cwd || process.env.HOME

            // WSL launchers (system32 wsl.exe / bash.exe) never inherit the
            // Windows working directory — the distro always starts in the
            // default user's home. Forward the requested directory explicitly
            // via `--cd`, which accepts both Linux and Windows paths.
            let wslCdArgs: string[] = []
            if (this.hostApp.platform === Platform.Windows && options.cwd) {
                const exe = options.command.toLowerCase()
                if (exe.endsWith('\\system32\\wsl.exe') || exe === 'wsl.exe' || exe.endsWith('\\system32\\bash.exe')) {
                    this.isWSL = true
                    wslCdArgs = ['--cd', options.cwd]
                    if (!fsSync.existsSync(options.cwd)) {
                        // Linux-side path: keep the ConPTY process in a real
                        // Windows directory, the real cwd rides on --cd.
                        cwd = process.env.USERPROFILE ?? process.env.HOME
                    }
                }
            }

            if (this.hostApp.platform === Platform.Windows && cwd) {
                cwd = msysToWindowsPath(cwd)
            }

            if (cwd && !fsSync.existsSync(cwd)) {
                console.warn('Ignoring non-existent CWD:', cwd)
                // The remembered/persisted CWD was deleted: fall back to the
                // user's home directory instead of inheriting the agent's cwd.
                cwd = process.env.USERPROFILE ?? process.env.HOME ?? undefined
            }

            const ptyOptions = {
                name: 'xterm-256color',
                cols: options.width ?? 80,
                rows: options.height ?? 30,
                encoding: null,
                cwd,
                env: env,
                // The setting picks which ConPTY implementation to run: node-pty's
                // bundled DLL (Windows Terminal's, which passes VT mouse tracking
                // through to fullscreen TUIs) or the one built into Windows.
                // node-pty has no other Windows backend, so this only selects the
                // DLL — never the backend itself.
                useConptyDll: this.config.store.terminal.useBundledConPTY && isWindowsBuild(WIN_BUILD_BUNDLED_CONPTY_SUPPORTED),
            }

            pty = await this.ptyInterface.spawn(options.command, [...wslCdArgs, ...options.args], ptyOptions)
            if (this.destroying) {
                pty.kill()
                pty.unsubscribeAll()
                return
            }

            this.guessedCWD = cwd ?? null
        }

        this.pty = pty

        // The true-PID probe runs in the Electron proxy's own forked zone, but
        // THIS `.then()` is registered from inside the Angular zone — a native
        // getWorkingDirectoryFromPID probe can block up to 3s and would hold
        // change detection hostage (whole window unclickable right after a
        // cross-window drop restores this session). Resolve CWD outside the zone.
        const runningPty = pty
        this.zone.runOutsideAngular(() => {
            runningPty.getTruePID().then(async () => {
                this.initialCWD = await this.getWorkingDirectory()
            })
        })

        this.open = true

        this.pty.subscribe('data', (array: Uint8Array) => {
            this.pty!.ackData(array.length)
            const data = Buffer.from(array)
            this.emitOutput(data)
            if (this.hostApp.platform === Platform.Windows) {
                this.guessWindowsCWD(data.toString())
            }
        })

        this.pauseAfterExit = options.pauseAfterExit
        const onClosed = (): void => {
            if (this.ptyClosed) {
                return
            }
            this.ptyClosed = true
            this.exitWaiter?.()
            if (this.destroying) {
                return
            }
            if (this.pauseAfterExit) {
                this.emitOutput(Buffer.from('\r\nPress any key to close\r\n'))
            } else if (this.open) {
                this.destroy()
            }
        }

        // Windows node-pty reports socket closure as 'exit' and may never send
        // 'close'. On POSIX the PTY can still be draining after the child exits.
        this.pty.subscribe('exit', () => {
            if (this.hostApp.platform === Platform.Windows) {
                onClosed()
            } else if (!this.pauseAfterExit && this.open) {
                this.destroy()
            }
        })
        this.pty.subscribe('close', onClosed)

        this.destroyed$.subscribe(() => this.pty!.unsubscribeAll())
    }

    getID (): string|null {
        return this.pty?.getID() ?? null
    }

    resize (columns: number, rows: number): void {
        this.pty?.resize(columns, rows)
    }

    write (data: Buffer): void {
        if (this.ptyClosed) {
            this.destroy()
        }
        if (this.open) {
            this.pty?.write(data)
        }
    }

    kill (signal?: string): void {
        this.pty?.kill(signal)
    }

    override async destroy (): Promise<void> {
        if (this.destroying) {
            return
        }
        this.destroying = true
        if (this.keepPTYAlive) {
            // Detach without killing the live PTY: drop our listeners/subjects
            // so the shell keeps running in the main process for the new window.
            this.pty?.unsubscribeAll()
            this.releaseRendererState()
            this.pty = null
            return
        }
        // ConPTY hosts are fragile when torn down with an active child. Give the
        // shell a graceful exit to finish first so outer shells (WSL/Git Bash,
        // plain cmd with clink, etc.) close cleanly before falling back to a
        // forced kill.
        const pty = this.pty
        if (this.hostApp.platform === Platform.Windows && pty && this.open && !this.ptyClosed) {
            const exited = new Promise<void>(resolve => {
                const timer = setTimeout(() => this.exitWaiter?.(), 2000)
                this.exitWaiter = () => {
                    this.exitWaiter = null
                    clearTimeout(timer)
                    resolve()
                }
            })
            try {
                // Ctrl+C first: a foreground process (sleep, vim, a server)
                // never reads the shell's stdin, so a bare `exit` just sits in
                // the line buffer until the 2s grace expires into a forced
                // ConPTY kill with the child still alive — exactly the teardown
                // that can crash the process. Interrupting the foreground job
                // lets the shell actually reach `exit`, so ConPTY closes with
                // no live child and the forced kill is skipped.
                pty.write(Buffer.from('\x03'))
                if (this.exitWaiter) {
                    pty.write(Buffer.from('\r\nexit\r\n'))
                }
            } catch { /* ignore */ }
            await exited
        }
        // BaseSession invokes gracefullyKillProcess(), including the Windows
        // fallback when the shell did not exit within the grace period.
        await super.destroy()
        try {
            if (this.hostApp.platform !== Platform.Windows && this.pty && !this.ptyClosed) {
                this.pty.kill()
            }
        } catch { /* ignore */ }
        this.pty = null
    }

    async getChildProcesses (): Promise<ChildProcess[]> {
        return this.pty?.getChildProcesses() ?? []
    }

    async gracefullyKillProcess (): Promise<void> {
        if (!this.pty || this.ptyClosed) {
            return
        }
        if (this.hostApp.platform === Platform.Windows) {
            this.kill()
        } else {
            await new Promise<void>((resolve) => {
                this.kill('SIGTERM')
                setTimeout(async () => {
                    try {
                        process.kill(await this.pty!.getPID(), 0)
                        // still alive
                        this.kill('SIGKILL')
                        resolve()
                    } catch {
                        resolve()
                    }
                }, 500)
            })
        }
    }

    /**
     * Adds the launch/initial directory to [[BaseSession.getCachedWorkingDirectory]]'s
     * reported/title value — still fully synchronous, so token snapshots never
     * hit the native PID probe.
     */
    override getCachedWorkingDirectory (): string|null {
        return this.expandHome(super.getCachedWorkingDirectory() ?? this.guessedCWD ?? this.initialCWD)
    }

    /**
     * bash 在 `\w` 提示符/标题里把 $HOME 缩写成 `~`（如 `~/src`）。标题来源的
     * CWD 必须转成绝对路径才能通过校验并交给新 PTY，否则 existsSync('~/src')
     * 失败会回退到 home。WSL 下的 `~` 指发行版的 home，不是 Windows 侧，故不展开。
     */
    private expandHome (cwd: string|null): string|null {
        if (cwd && cwd.startsWith('~') && !this.isWSL) {
            return os.homedir() + cwd.substring(1)
        }
        return cwd
    }

    supportsWorkingDirectory (): boolean {
        if (this.isWSL) {
            // WSL shells only support CWD detection when they actively report
            // it (OSC 1337 or a path-carrying window title). The Windows-side
            // guessedCWD is merely the launch directory, never the real Linux
            // cwd, so it must not count here.
            return !!(this.reportedCWD ?? this.titleCWD)
        }
        return !!(this.initialCWD ?? this.reportedCWD ?? this.titleCWD ?? this.guessedCWD)
    }

    async getWorkingDirectory (): Promise<string|null> {
        if (this.reportedCWD) {
            return this.reportedCWD
        }
        // bash-like shells embed the current directory in their window title
        // (OSC 0/2). Unix-style results can't be validated from the Windows
        // side, so hand them out as-is.
        if (this.titleCWD && (this.isWSL || /^[~/]/.test(this.titleCWD))) {
            return this.expandHome(this.titleCWD)
        }
        if (this.isWSL) {
            // Without a shell report there's nothing reliable to return: the
            // Windows-side CWD of wsl.exe is just the launch directory.
            return null
        }
        let cwd: string|null = null
        try {
            cwd = await this.pty?.getWorkingDirectory() ?? null
        } catch (exc) {
            // PTY process is already gone (e.g. after a session was killed or
            // right when it starts) — nothing to report, don't spam the console.
            if (/NtQueryInformationProcess|invalid process handle|not found|no such process/i.test(exc instanceof Error ? exc.message : String(exc))) {
                return null
            }
            this.logger.debug('Could not read working directory:', exc)
        }

        try {
            cwd = await fs.realpath(cwd)
        } catch {}

        if (this.hostApp.platform === Platform.Windows) {
            if (cwd === process.env.WINDIR) {
                cwd = null
            }
            // Some shells (cmd.exe) never update the process CWD, so
            // pty.getWorkingDirectory() always returns the startup value.
            // When a prompt/title-derived path differs from the pty value,
            // prefer it as the more accurate source.
            const derived = this.guessedCWD ?? this.titleCWD
            if (derived && derived !== cwd) {
                cwd = derived
            }
        }

        cwd = cwd ?? this.guessedCWD ?? this.titleCWD ?? null

        try {
            await fs.access(cwd)
        } catch {
            return null
        }
        return cwd
    }

    private guessWindowsCWD (data: string) {
        const match = windowsDirectoryRegex.exec(data)
        if (match) {
            // Only accept paths that actually resolve to a directory, so shell
            // banners (e.g. `C:\...\bash.exe` from Git Bash/WSL startup), URLs
            // and other non-path text never pollute guessedCWD.
            try {
                if (fsSync.statSync(match[0]).isDirectory()) {
                    this.guessedCWD = match[0]
                }
            } catch {
                // not a real directory on disk — ignore
            }
        }
    }
}
