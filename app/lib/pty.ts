import { ipcMain, powerMonitor, utilityProcess, UtilityProcess } from 'electron'
import * as path from 'path'
import { v4 as uuidv4 } from 'uuid'
import { Application } from './app'
import { HostedConnection, registerHostedConnectionEndpoints, dropWindowClaims, destroyAllConnections } from './hostedConnection'
import { PTYHostCommand, PTYHostEvent } from './ptyProtocol'
import { runConsoleListProbe } from './consoleListBridge'
import type { PTYHostRuntime } from './ptyHostRuntime'

/** Watchdog cadence: probe the host, and how long to wait for its answer. */
const PING_INTERVAL_MS = 2000
const PONG_TIMEOUT_MS = 5000

interface PTYHostBackend {
    activeCount: number
    pendingConsoleQueries: number
    readonly perSession: boolean
    readonly inProcess: boolean
    send: (command: PTYHostCommand) => void
    acquire: () => void
    release: () => void
    terminate: () => void
    suspendWatchdog: () => void
    resumeWatchdog: () => void
}

/**
 * In-process PTY host used on POSIX (Linux / macOS).
 *
 * Hosting node-pty directly in the Electron main process avoids Chromium's
 * `utilityProcess` launcher setting Linux's irreversible `PR_SET_NO_NEW_PRIVS`
 * (`NoNewPrivs: 1`) flag, which otherwise breaks `sudo`, `su`, and `pkexec`
 * inside local terminal sessions. Cross-window transfers and reloads still
 * survive because the PTY lives in the main process, not the renderer.
 */
class InProcessPTYHost implements PTYHostBackend {
    activeCount = 0
    pendingConsoleQueries = 0
    readonly perSession = false
    readonly inProcess = true

    private runtime: PTYHostRuntime
    private queue: PTYHostCommand[] = []
    private scheduled = false
    private terminated = false

    constructor (private manager: PTYManager) {
        // Lazy-require so Windows main process never pulls in node-pty.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { PTYHostRuntime: Runtime } = require('./ptyHostRuntime') as { PTYHostRuntime: typeof PTYHostRuntime }
        this.runtime = new Runtime((event: PTYHostEvent) => {
            this.manager.onHostMessage(this, event)
        })
    }

    send (command: PTYHostCommand): void {
        if (this.terminated) {
            return
        }
        // Always dispatch asynchronously in FIFO order so `pty:spawn` returns
        // the id to the renderer before `node-pty.spawn` executes (or reports
        // a synchronous spawn error), matching utilityProcess IPC semantics.
        this.queue.push(command)
        if (!this.scheduled) {
            this.scheduled = true
            setImmediate(() => this.flushQueue())
        }
    }

    acquire (): void {
        this.activeCount++
    }

    release (): void {
        this.activeCount--
    }

    terminate (): void {
        if (this.terminated) {
            return
        }
        this.terminated = true
        this.queue = []
        this.runtime.destroyAll()
    }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    suspendWatchdog (): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    resumeWatchdog (): void { }

    private isTerminated (): boolean {
        return this.terminated
    }

    private flushQueue (): void {
        this.scheduled = false
        if (this.isTerminated()) {
            this.queue = []
            return
        }
        const pending = this.queue
        this.queue = []
        for (const command of pending) {
            if (this.isTerminated()) {
                break
            }
            this.runtime.handleCommand(command)
        }
    }
}

/**
 * One PTY host utility process. node-pty lives here on Windows, so a native
 * ConPTY teardown crash or a hung native call cannot take down the app — the
 * main process only loses the sessions this host owned and can start a fresh
 * one.
 *
 * The host is deliberately NOT tied to a window: it is owned by the main
 * process and addressed by PTY id, which keeps cross-window transfers working
 * (the PTY never moves; only the attached window changes).
 */
class PTYHost implements PTYHostBackend {
    activeCount = 0
    pendingConsoleQueries = 0
    readonly inProcess = false

    private process: UtilityProcess
    private ready = false
    private killed = false
    private pending: PTYHostCommand[] = []
    private pingTimer: ReturnType<typeof setInterval>|null = null
    private pongTimer: ReturnType<typeof setTimeout>|null = null
    private exitFallbackTimer: ReturnType<typeof setTimeout>|null = null

    constructor (private manager: PTYManager, public readonly perSession: boolean) {
        this.process = utilityProcess.fork(path.join(__dirname, 'ptyHost.js'), [], { serviceName: 'tabby-pty-host' })
        this.process.on('spawn', () => {
            if (this.killed) {
                try {
                    this.process.kill()
                } catch { /* ignore */ }
                return
            }
            this.ready = true
            const pending = this.pending
            this.pending = []
            for (const command of pending) {
                this.process.postMessage(command)
            }
            this.armPing()
        })
        this.process.on('message', (message: PTYHostEvent) => {
            if (message.t === 'pong') {
                this.clearPongTimeout()
                return
            }
            this.manager.onHostMessage(this, message)
        })
        this.process.on('exit', () => {
            this.killed = true
            this.ready = false
            this.pending = []
            this.disposeTimers()
            this.manager.onHostExit(this)
        })
    }

    send (command: PTYHostCommand): void {
        if (this.killed) {
            return
        }
        if (this.ready) {
            this.process.postMessage(command)
        } else {
            this.pending.push(command)
        }
    }

    acquire (): void {
        this.activeCount++
    }

    release (): void {
        this.activeCount--
    }

    /** Kill the process; the `exit` handler does the pool/connection cleanup. */
    terminate (): void {
        if (this.killed) {
            return
        }
        this.killed = true
        this.disposeTimers()
        let killAccepted = false
        try {
            killAccepted = this.process.kill()
        } catch { /* already gone */ }
        // If kill() failed (process not yet spawned or already dead) or a hung
        // POSIX host ignores SIGTERM, force cleanup after a short grace window
        // and escalate to SIGKILL so connections never stay wedged.
        const fallbackDelay = killAccepted ? 2000 : 0
        this.exitFallbackTimer = setTimeout(() => {
            this.exitFallbackTimer = null
            if (process.platform !== 'win32') {
                const pid = this.process.pid
                if (pid && pid > 0) {
                    try {
                        process.kill(pid, 'SIGKILL')
                    } catch { /* already exited */ }
                }
            }
            this.manager.onHostExit(this)
        }, fallbackDelay)
        this.exitFallbackTimer.unref()
    }

    /** Pause watchdog timers across OS sleep so waking up never triggers a false hang kill. */
    suspendWatchdog (): void {
        if (this.killed) {
            return
        }
        if (this.pingTimer) {
            clearInterval(this.pingTimer)
            this.pingTimer = null
        }
        this.clearPongTimeout()
    }

    /** Re-arm watchdog timers after OS resume. */
    resumeWatchdog (): void {
        if (this.killed || !this.ready || this.pingTimer) {
            return
        }
        this.armPing()
    }

    private armPing (): void {
        this.pingTimer = setInterval(() => {
            this.send({ t: 'ping' })
            if (!this.pongTimer) {
                this.armPongTimeout()
            }
        }, PING_INTERVAL_MS)
        this.pingTimer.unref()
        // Send the initial probe immediately so the first pong timeout does
        // not implicitly rely on PING_INTERVAL_MS < PONG_TIMEOUT_MS.
        this.send({ t: 'ping' })
        this.armPongTimeout()
    }

    private armPongTimeout (): void {
        this.clearPongTimeout()
        this.pongTimer = setTimeout(() => {
            this.pongTimer = null
            // The host stopped answering: it is hung. Killing it turns "all local
            // terminals stall forever" into "they close and the host restarts".
            this.manager.onHostHung(this)
        }, PONG_TIMEOUT_MS)
        this.pongTimer.unref()
    }

    private clearPongTimeout (): void {
        if (this.pongTimer) {
            clearTimeout(this.pongTimer)
            this.pongTimer = null
        }
    }

    private disposeTimers (): void {
        if (this.pingTimer) {
            clearInterval(this.pingTimer)
            this.pingTimer = null
        }
        this.clearPongTimeout()
        if (this.exitFallbackTimer) {
            clearTimeout(this.exitFallbackTimer)
            this.exitFallbackTimer = null
        }
    }
}

/**
 * Main-process bookkeeping for one local PTY, mirroring the other hosted
 * connections (SSH/serial/telnet): window attachers, the abandonment grace
 * timer and teardown. The node-pty handle itself lives in the owning
 * [[PTYHost]].
 */
class PTYConnection extends HostedConnection {
    protected readonly protocol = 'pty'

    private pid = 0
    private pidSettled = false
    private pidWaiters: ((pid: number) => void)[] = []
    private cleaned = false
    private exitEmitted = false
    private closeEmitted = false
    private pendingTerminalEvents: { event: string, args: any[] }[] = []
    private closeFallbackTimer: ReturnType<typeof setTimeout>|null = null

    constructor (id: string, app: Application, public host: PTYHostBackend, initialAttacher?: number) {
        super(id, app, initialAttacher)
    }

    /** Resolves once the host has reported the pid (0 if it never will). */
    waitForPID (): Promise<number> {
        if (this.pidSettled) {
            return Promise.resolve(this.pid)
        }
        return new Promise(resolve => this.pidWaiters.push(resolve))
    }

    setPID (pid: number): void {
        if (pid > 0 || !this.pidSettled) {
            this.settlePID(pid)
        }
    }

    resize (columns: number, rows: number): void {
        this.host.send({ t: 'resize', id: this.id, cols: columns, rows })
    }

    ackData (length: number): void {
        this.host.send({ t: 'ack', id: this.id, length })
    }

    override onAttach (): void {
        this.host.send({ t: 'reset-in-flight', id: this.id })
        if (this.pendingTerminalEvents.length && this.attachers.size > 0) {
            const pending = this.pendingTerminalEvents
            this.pendingTerminalEvents = []
            // Defer terminal replay one tick so ptyHost's reset-in-flight data
            // frames reach the renderer ahead of exit/close.
            setImmediate(() => {
                if (!this.attachers.size && !this.closed) {
                    this.pendingTerminalEvents.unshift(...pending)
                    return
                }
                for (const item of pending) {
                    this.deliverTerminalEvent(item.event, item.args)
                }
            })
        }
    }

    override onDetach (): void {
        this.host.send({ t: 'pause-delivery', id: this.id, paused: true })
    }

    override kill (signal?: string): void {
        this.cancelGrace()
        if (!this.closed) {
            this.closed = true
            this.host.send({ t: 'kill', id: this.id, signal })
            if (this.pendingTerminalEvents.length) {
                this.pendingTerminalEvents = []
                if (!this.closeEmitted) {
                    this.closeEmitted = true
                    this.emit('close')
                }
                this.finalizeCleanup()
            }
            return
        }
        // Allow escalating signals (e.g. SIGTERM -> SIGKILL on POSIX) while
        // the PTY is still shutting down in ptyHost.
        if (signal && !this.cleaned) {
            this.host.send({ t: 'kill', id: this.id, signal })
        }
    }

    protected doWrite (data: Buffer): void {
        this.host.send({ t: 'write', id: this.id, data })
    }

    protected doDestroy (): void {
        this.host.send({ t: 'kill', id: this.id })
        if (this.pendingTerminalEvents.length) {
            // The PTY already exited/closed in ptyHost during a zero-attacher
            // gap and no target ever attached, so ptyHost will not emit another
            // exit/close — finalize registry and host accounting now.
            this.pendingTerminalEvents = []
            this.finalizeCleanup()
        }
    }

    /** A node-pty event from the host; exit/close finalise the connection. */
    onHostEvent (event: string, args: any[]): void {
        const isExit = event === 'exit'
        const isClose = event === 'close'
        if ((isExit || isClose) && !this.attachers.size && !this.closed) {
            // Buffer terminal events during a zero-attacher cross-window
            // transfer gap so the target window receives buffered output and
            // exit/close on attach (or grace timer destroys if abandoned).
            if (!this.pidSettled) {
                this.settlePID(0)
            }
            this.pendingTerminalEvents.push({ event, args })
            return
        }
        if (isExit || isClose) {
            this.deliverTerminalEvent(event, args)
            return
        }
        this.emit(event, ...args)
    }

    private deliverTerminalEvent (event: string, args: any[]): void {
        const isExit = event === 'exit'
        const isClose = event === 'close'
        if (isExit) {
            if (this.exitEmitted) {
                return
            }
            this.exitEmitted = true
        }
        if (isClose) {
            if (this.closeEmitted) {
                return
            }
            this.closeEmitted = true
        }
        this.closed = true
        this.cancelGrace()
        if (!this.pidSettled) {
            this.settlePID(0)
        }
        this.emit(event, ...args)
        if (isClose || isExit && process.platform === 'win32') {
            this.finalizeCleanup()
        } else if (isExit && !this.cleaned && !this.closeFallbackTimer) {
            // POSIX PTYs may still drain trailing data and emit 'close' after
            // 'exit' (needed for pauseAfterExit). Keep the entry until 'close',
            // with a fallback slightly longer than ptyHost's 1000ms dispose.
            this.closeFallbackTimer = setTimeout(() => {
                this.closeFallbackTimer = null
                if (!this.closeEmitted) {
                    this.closeEmitted = true
                    this.emit('close')
                }
                this.finalizeCleanup()
            }, 1500)
            this.closeFallbackTimer.unref()
        }
    }

    /** The owning host crashed or hung: this PTY is gone for good. */
    onHostGone (): void {
        this.closed = true
        this.cancelGrace()
        this.settlePID(0)
        if (!this.exitEmitted) {
            this.exitEmitted = true
            this.emit('exit', { exitCode: -1 })
        }
        if (!this.closeEmitted) {
            this.closeEmitted = true
            this.emit('close')
        }
        this.finalizeCleanup()
    }

    private finalizeCleanup (): void {
        this.pendingTerminalEvents = []
        if (this.closeFallbackTimer) {
            clearTimeout(this.closeFallbackTimer)
            this.closeFallbackTimer = null
        }
        if (!this.cleaned) {
            this.cleaned = true
            this.notifyClosed()
        }
    }

    private settlePID (pid: number): void {
        this.pid = pid
        this.pidSettled = true
        const waiters = this.pidWaiters
        this.pidWaiters = []
        for (const resolve of waiters) {
            resolve(pid)
        }
    }
}

/**
 * Owns the PTY host pool and proxies renderer IPC to it.
 *
 * - On Windows, node-pty runs inside Electron `utilityProcess` host(s)
 *   (`'per-session'` by default, or `'shared'` via `terminal.ptyHostMode`) so
 *   a native ConPTY teardown crash cannot kill the app.
 * - On POSIX (Linux / macOS), node-pty runs directly in-process in the main
 *   process (`InProcessPTYHost`) by default, avoiding Chromium's
 *   `PR_SET_NO_NEW_PRIVS` flag on Linux utility processes so `sudo`/`pkexec`
 *   work natively regardless of `--no-sandbox`.
 */
export class PTYManager {
    private connections: Record<string, PTYConnection|undefined> = Object.create(null)
    private hosts = new Set<PTYHostBackend>()
    private sharedHost: PTYHostBackend|null = null
    private inProcessHost: InProcessPTYHost|null = null
    private app!: Application
    private powerListenersBound = false
    private readonly onPowerSuspend = (): void => {
        for (const host of this.hosts) {
            host.suspendWatchdog()
        }
    }

    private readonly onPowerResume = (): void => {
        for (const host of this.hosts) {
            host.resumeWatchdog()
        }
    }

    init (app: Application): void {
        this.app = app

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!this.powerListenersBound && typeof powerMonitor?.on === 'function') {
            this.powerListenersBound = true
            powerMonitor.on('suspend', this.onPowerSuspend)
            powerMonitor.on('resume', this.onPowerResume)
        }

        ipcMain.on('pty:spawn', (event, ...options) => {
            const id = uuidv4().toString()
            event.returnValue = id
            const host = this.assignHost()
            const conn = new PTYConnection(id, app, host, event.sender.id)
            conn.bindCleanup(() => {
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete this.connections[id]
                host.release()
                this.maybeReap(host)
            })
            this.connections[id] = conn
            host.acquire()
            host.send({ t: 'spawn', id, args: options })
        })

        // pty:attach / pty:detach / pty:kill / pty:write — the shared hosted-
        // connection endpoints, exactly like SSH/serial/telnet.
        registerHostedConnectionEndpoints('pty', this.connections)

        ipcMain.handle('pty:get-pid', (_event, id) => this.connections[id]?.waitForPID() ?? 0)

        ipcMain.on('pty:resize', (_event, id, columns, rows) => {
            this.connections[id]?.resize(columns, rows)
        })

        ipcMain.on('pty:ack-data', (_event, id, length) => {
            this.connections[id]?.ackData(length)
        })
    }

    /** Drops one window's claims; abandoned connections die after the grace period. */
    windowClosed (webContentsId: number): void {
        dropWindowClaims(this.connections, webContentsId)
    }

    destroyAll (): void {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.powerListenersBound && typeof powerMonitor?.off === 'function') {
            this.powerListenersBound = false
            powerMonitor.off('suspend', this.onPowerSuspend)
            powerMonitor.off('resume', this.onPowerResume)
        }
        destroyAllConnections(this.connections)
        for (const host of this.hosts) {
            host.terminate()
        }
        this.hosts.clear()
        this.sharedHost = null
        this.inProcessHost = null
    }

    /** @hidden host callback: route one event to its connection. */
    onHostMessage (host: PTYHostBackend, message: PTYHostEvent): void {
        if (message.t === 'pong') {
            return
        }
        if (message.t === 'console-process-list') {
            this.queryConsoleProcessList(host, message.reqId, message.agentPath, message.pid)
            return
        }
        const conn = this.connections[message.id]
        switch (message.t) {
            case 'spawned':
                conn?.setPID(message.pid)
                break
            case 'error':
                // The host owns the real spawn, so this is the only place the
                // reason (e.g. a missing conpty.dll) can be surfaced at all.
                console.error(`[pty] Failed to spawn ${message.id}: ${message.message}`)
                conn?.onHostGone()
                break
            case 'event':
                conn?.onHostEvent(message.event, message.args)
                break
        }
    }

    /** @hidden host callback: every PTY it owned is gone. */
    onHostExit (host: PTYHostBackend): void {
        if (!this.hosts.delete(host)) {
            return
        }
        if (this.sharedHost === host) {
            this.sharedHost = null
        }
        if (this.inProcessHost === host) {
            this.inProcessHost = null
        }
        for (const conn of Object.values(this.connections)) {
            if (conn && conn.host === host) {
                conn.onHostGone()
            }
        }
    }

    /** @hidden host callback: hung (watchdog timeout) — kill and let exit clean up. */
    onHostHung (host: PTYHostBackend): void {
        // Drop sharedHost immediately so new tabs spawned before the OS exit
        // event arrives do not attach to a dying host.
        if (this.sharedHost === host) {
            this.sharedHost = null
        }
        host.terminate()
    }

    private assignHost (): PTYHostBackend {
        const mode = this.mode
        if (mode === 'in-process') {
            if (!this.inProcessHost) {
                this.inProcessHost = new InProcessPTYHost(this)
                this.hosts.add(this.inProcessHost)
            }
            return this.inProcessHost
        }
        if (mode === 'per-session') {
            const host = new PTYHost(this, true)
            this.hosts.add(host)
            return host
        }
        if (!this.sharedHost) {
            this.sharedHost = new PTYHost(this, false)
            this.hosts.add(this.sharedHost)
        }
        return this.sharedHost
    }

    private maybeReap (host: PTYHostBackend): void {
        if (host.inProcess) {
            return
        }
        // Reap idle per-session hosts (and an idle shared host if the user
        // switched to per-session mode at runtime) so no utility process leaks.
        if ((host.perSession || this.mode === 'per-session') && host.activeCount === 0 && host.pendingConsoleQueries === 0) {
            if (this.sharedHost === host) {
                this.sharedHost = null
            }
            host.terminate()
        }
    }

    /**
     * Runs node-pty's Windows `conpty_console_list` native probe in a short-lived
     * `utilityProcess` instead of `child_process.fork` from `ptyHost`:
     * `runAsNode: false` breaks `child_process.fork`, and keeping `FreeConsole`
     * out of `ptyHost` avoids disturbing other sessions in `shared` mode.
     */
    private async queryConsoleProcessList (host: PTYHostBackend, reqId: number, agentPath: string, pid: number): Promise<void> {
        if (process.platform !== 'win32' || !(pid > 0) || !agentPath) {
            host.send({ t: 'console-process-list-result', reqId, pids: [] })
            return
        }

        host.pendingConsoleQueries++
        let pids: number[] = []
        try {
            pids = await runConsoleListProbe(pid, () => utilityProcess.fork(
                path.join(__dirname, 'consoleListAgent.js'),
                [agentPath, String(pid)],
                { serviceName: 'tabby-console-list' },
            ))
        } finally {
            host.pendingConsoleQueries--
        }
        host.send({ t: 'console-process-list-result', reqId, pids })
        if ((host.perSession || this.mode === 'per-session') && host.activeCount === 0 && host.pendingConsoleQueries === 0) {
            setTimeout(() => this.maybeReap(host), 100).unref()
        }
    }

    private get mode (): 'in-process'|'shared'|'per-session' {
        const configured = this.app.configStore?.terminal?.ptyHostMode
        if (process.platform === 'win32') {
            if (configured === 'shared' || configured === 'per-session') {
                return configured
            }
            return 'per-session'
        }
        // On Linux/macOS, host node-pty in the main process by default (and for
        // legacy configs carrying the old `'shared'` default) so Chromium's
        // utilityProcess never imposes Linux `PR_SET_NO_NEW_PRIVS` on local shells.
        if (configured === 'per-session') {
            return 'per-session'
        }
        return 'in-process'
    }
}
