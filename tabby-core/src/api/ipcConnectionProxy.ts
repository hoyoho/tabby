import { ipcRenderer, IpcRendererEvent } from 'electron'

/**
 * Renderer-side stand-in for a connection hosted in the Electron main process
 * (serial port, telnet socket, …). The real handle lives in the main process
 * (`app/lib/<protocol>.ts`) and survives cross-window transfers because it is
 * never re-opened; this proxy only forwards `<protocol>:<id>:*` IPC events,
 * mirroring how local PTYs are accessed via `ElectronPTYProxy`.
 */
export abstract class IPCConnectionProxy<Event extends string> {
    protected id: string|null = null
    private handlers = new Map<Event, Set<(...args: any[]) => void>>()
    private wiredChannels = new Map<string, (_e: IpcRendererEvent, ...args: any[]) => void>()
    private rejectPendingOpen: ((err: Error) => void)|null = null
    private nextDrainToken = 1
    private drainWaiters = new Set<() => void>()

    getID (): string|null {
        return this.id
    }

    on (event: Event, handler: (...args: any[]) => void): void {
        if (!this.handlers.has(event)) {
            this.handlers.set(event, new Set())
        }
        this.handlers.get(event)!.add(handler)
        if (this.id && !this.rejectPendingOpen) {
            this.wireEvent(event)
        }
    }

    /**
     * Synchronously claims an existing main-process connection (cross-window
     * transfer). Returns false if the connection is gone.
     */
    tryRestoreSync (id: string): boolean {
        this.unsubscribeAll()
        const ok: boolean = ipcRenderer.sendSync(`${this.protocol}:attach`, id)
        if (!ok) {
            return false
        }
        this.id = id
        this.wire()
        return true
    }

    /**
     * Claims an existing main-process connection (cross-window transfer).
     * Returns false if the connection is gone — caller falls back to a fresh
     * connect.
     */
    async tryRestore (id: string): Promise<boolean> {
        return this.tryRestoreSync(id)
    }

    write (data: Buffer): void {
        if (this.id) {
            ipcRenderer.send(`${this.protocol}:write`, this.id, data)
        }
    }

    ackData (length: number): void {
        if (this.id && length > 0) {
            ipcRenderer.send(`${this.protocol}:ack`, this.id, length)
        }
    }

    drainOutput (): Promise<void> {
        const id = this.id
        if (!id) {
            return Promise.resolve()
        }
        const token = this.nextDrainToken++
        return new Promise(resolve => {
            const channel = `${this.protocol}:${id}:drained`
            let settled = false
            let cleanup = (): void => undefined
            const finish = () => {
                if (settled) {
                    return
                }
                settled = true
                this.drainWaiters.delete(finish)
                cleanup()
                resolve()
            }
            const onDrained = (_e: unknown, replyToken: number) => {
                if (replyToken === token) {
                    finish()
                }
            }
            cleanup = () => {
                ipcRenderer.off(channel, onDrained)
                ipcRenderer.off(`${this.protocol}:${id}:close`, finish)
            }
            this.drainWaiters.add(finish)
            ipcRenderer.on(channel, onDrained)
            ipcRenderer.once(`${this.protocol}:${id}:close`, finish)
            ipcRenderer.send(`${this.protocol}:drain`, id, token)
        })
    }

    /** Releases the connection without killing it (cross-window transfer). */
    detach (): void {
        this.rejectPendingOpen?.(new Error('Connection detached before opening'))
        if (this.id) {
            ipcRenderer.send(`${this.protocol}:detach`, this.id)
        }
        this.unsubscribeAll()
        this.id = null
    }

    destroy (): void {
        this.rejectPendingOpen?.(new Error('Connection closed before opening'))
        if (this.id) {
            ipcRenderer.send(`${this.protocol}:kill`, this.id)
        }
        this.unsubscribeAll()
        this.handlers.clear()
        this.id = null
    }

    unsubscribeAll (): void {
        for (const finish of [...this.drainWaiters]) {
            finish()
        }
        this.drainWaiters.clear()
        for (const [channel, listener] of this.wiredChannels) {
            ipcRenderer.off(channel, listener)
        }
        this.wiredChannels.clear()
    }

    /** IPC namespace of the hosted connection, e.g. `'serial'`. */
    protected abstract readonly protocol: string

    /** Spawns the connection in the main process and waits for its open event. */
    protected async spawnAndAwaitOpen (...spawnArgs: any[]): Promise<void> {
        const id: string = ipcRenderer.sendSync(`${this.protocol}:spawn`, ...spawnArgs)
        this.id = id
        await new Promise<void>((resolve, reject) => {
            const openHandler = () => {
                // eslint-disable-next-line @typescript-eslint/no-use-before-define
                cleanup()
                this.wire()
                resolve()
            }
            const errorHandler = (_e: IpcRendererEvent, message: string) => {
                // eslint-disable-next-line @typescript-eslint/no-use-before-define
                cleanup()
                this.unsubscribeAll()
                this.id = null
                reject(new Error(message))
            }
            const closeHandler = () => {
                // eslint-disable-next-line @typescript-eslint/no-use-before-define
                cleanup()
                this.unsubscribeAll()
                this.id = null
                reject(new Error('Connection closed before opening'))
            }
            const cleanup = () => {
                this.rejectPendingOpen = null
                ipcRenderer.off(`${this.protocol}:${id}:open`, openHandler)
                ipcRenderer.off(`${this.protocol}:${id}:error`, errorHandler)
                ipcRenderer.off(`${this.protocol}:${id}:close`, closeHandler)
            }
            this.rejectPendingOpen = err => {
                cleanup()
                reject(err)
            }
            // Wait for open before wiring session handlers so startup failures
            // reject cleanly with the real error instead of double-firing.
            ipcRenderer.on(`${this.protocol}:${id}:open`, openHandler)
            ipcRenderer.on(`${this.protocol}:${id}:error`, errorHandler)
            ipcRenderer.on(`${this.protocol}:${id}:close`, closeHandler)
        })
    }

    /** Hook after each delivered event batch — e.g. telnet acks data here. */
    protected afterEvent (_event: Event, _args: any[]): void { /* optional */ }

    private wire (): void {
        if (!this.id) {
            return
        }
        for (const event of this.handlers.keys()) {
            this.wireEvent(event)
        }
    }

    private wireEvent (event: Event): void {
        if (!this.id) {
            return
        }
        const handlers = this.handlers.get(event)
        if (!handlers) {
            return
        }
        const channel = `${this.protocol}:${this.id}:${event}`
        if (this.wiredChannels.has(channel)) {
            return
        }
        const listener = (_e: IpcRendererEvent, ...args: any[]) => {
            // Electron's structured clone delivers main-process Buffers as
            // plain Uint8Arrays; wrap zero-copy as Buffer so downstream
            // parsers (e.g. Buffer.indexOf for multi-byte sequences) and
            // ack hooks see a real Buffer.
            if (event === 'data' && args[0] instanceof Uint8Array && !Buffer.isBuffer(args[0])) {
                args[0] = Buffer.from(args[0].buffer, args[0].byteOffset, args[0].byteLength)
            }
            try {
                for (const handler of [...handlers]) {
                    handler(...args)
                }
            } finally {
                if (this.id) {
                    this.afterEvent(event, args)
                }
            }
        }
        this.wiredChannels.set(channel, listener)
        ipcRenderer.on(channel, listener)
    }
}
