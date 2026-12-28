/**
 * Minimal transport contract a main-process connection manager needs from the
 * application host. Kept free of Electron imports so the connection lifecycle
 * and window-claim state machine can be tested directly under Node.
 */
export interface HostedConnectionHost {
    sendToWebContents: (webContentsIds: Iterable<number>, event: string, ...args: any[]) => void
}

/**
 * How long a connection with zero attached renderers survives. Covers the
 * cross-window drag race: the source window detaches (keepPTYAlive) before
 * the target window attaches, and a dropped/failed transfer must not leak
 * the underlying OS resource forever.
 */
export const GRACE_PERIOD_MS = 10000

/**
 * Common base for main-process-hosted connections (PTY, serial port, telnet
 * socket, …). The renderer only sees the connection through IPC events
 * (`<protocol>:<id>:*`) delivered only to windows in `attachers`; a
 * connection whose last renderer went away (or never attached) is destroyed
 * after the grace period.
 */
export abstract class HostedConnection {
    closed = false
    readonly attachers = new Set<number>()
    private attacherCounts = new Map<number, number>()
    private graceTimer: ReturnType<typeof setTimeout>|null = null
    private cleanup: (() => void)|null = null

    constructor (
        protected readonly id: string,
        protected readonly app: HostedConnectionHost,
        initialAttacher?: number,
        private readonly gracePeriodMs = GRACE_PERIOD_MS,
    ) {
        if (initialAttacher !== undefined) {
            this.addAttacher(initialAttacher)
        }
    }

    /** Ref-counted window claim so two proxies briefly coexisting in the same window do not drop each other on detach. */
    addAttacher (webContentsId: number): void {
        const next = (this.attacherCounts.get(webContentsId) ?? 0) + 1
        this.attacherCounts.set(webContentsId, next)
        this.attachers.add(webContentsId)
    }

    /** Decrements one proxy's claim; removes the window only when its last proxy detaches. */
    removeAttacher (webContentsId: number): boolean {
        const current = this.attacherCounts.get(webContentsId)
        if (!current) {
            return this.attachers.delete(webContentsId)
        }
        if (current > 1) {
            this.attacherCounts.set(webContentsId, current - 1)
            return false
        }
        this.attacherCounts.delete(webContentsId)
        return this.attachers.delete(webContentsId)
    }

    /** Returns true if another window or another proxy in the same window holds a claim. */
    hasOtherClaims (webContentsId: number): boolean {
        if (this.attachers.size > 1) {
            return true
        }
        return (this.attacherCounts.get(webContentsId) ?? 0) > 1
    }

    /** Drops every claim held by a window that closed or reloaded. */
    dropAttacher (webContentsId: number): boolean {
        this.attacherCounts.delete(webContentsId)
        return this.attachers.delete(webContentsId)
    }

    cancelGrace (): void {
        if (this.graceTimer) {
            clearTimeout(this.graceTimer)
            this.graceTimer = null
        }
    }

    /** Starts the abandoned-connection countdown (no-op if attachers remain). */
    armGrace (): void {
        if (this.graceTimer !== null || this.closed || this.attachers.size) {
            return
        }
        this.graceTimer = setTimeout(() => {
            this.graceTimer = null
            if (!this.attachers.size && !this.closed) {
                this.destroy()
            }
        }, this.gracePeriodMs)
        this.graceTimer.unref()
    }

    destroy (): void {
        if (this.closed) {
            return
        }
        this.closed = true
        this.cancelGrace()
        this.doDestroy()
    }

    /** Tears down the connection; subclasses (PTY) may forward a POSIX signal. */
    kill (_signal?: string): void {
        this.destroy()
    }

    write (data: Buffer): void {
        if (this.closed) {
            return
        }
        try {
            this.doWrite(data)
        } catch { /* connection may have just died */ }
    }

    /** Called when a renderer attaches; subclasses may reset/resume flow control. */
    onAttach (): void { /* optional hook */ }

    /** Called when the last renderer detaches; subclasses may pause delivery. */
    onDetach (): void { /* optional hook */ }

    /** Lets the owning manager drop its registry entry once the connection is done. */
    bindCleanup (fn: () => void): void {
        this.cleanup = fn
    }

    /** IPC namespace of this connection kind, e.g. `'serial'`. */
    protected abstract readonly protocol: string

    protected abstract doWrite (data: Buffer): void

    /** Tears the underlying OS resource down; `closed` is already set. */
    protected abstract doDestroy (): void

    /** Delivers an event only to the renderers currently attached to this connection. */
    protected emit (event: string, ...args: any[]): void {
        this.app.sendToWebContents(this.attachers, `${this.protocol}:${this.id}:${event}`, ...args)
    }

    /** Delays the registry cleanup until after the last event is emitted. */
    protected notifyClosed (): void {
        setImmediate(() => this.cleanup?.())
    }
}

/** Drops one window's claims; abandoned connections die after the grace period. */
export function dropWindowClaims (
    connections: Record<string, HostedConnection|undefined>,
    webContentsId: number,
): void {
    for (const conn of Object.values(connections)) {
        if (!conn) {
            continue
        }
        if (conn.dropAttacher(webContentsId)) {
            if (!conn.attachers.size && !conn.closed) {
                conn.onDetach()
            }
            conn.armGrace()
        }
    }
}

export function destroyAllConnections (connections: Record<string, HostedConnection|undefined>): void {
    for (const conn of Object.values(connections)) {
        conn?.destroy()
    }
}
