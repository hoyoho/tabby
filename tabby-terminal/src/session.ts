import { Observable, Subject } from 'rxjs'
import { Logger } from 'tabby-core'
import { LoginScriptProcessor, LoginScriptsOptions } from './middleware/loginScriptProcessing'
import { OSCProcessor } from './middleware/oscProcessing'
import { SessionMiddlewareStack } from './api/middleware'

/** Output kept for a session whose terminal hasn't been shown yet (tab never focused). */
const MAX_INITIAL_DATA_BUFFER = 8 * 1024 * 1024

/**
 * A session object for a [[BaseTerminalTabComponent]]
 * Extend this to implement custom I/O and process management for your terminal tab
 */
export abstract class BaseSession {
    open: boolean
    readonly oscProcessor = new OSCProcessor()
    readonly middleware = new SessionMiddlewareStack()
    protected output = new Subject<string>()
    protected binaryOutput = new Subject<Buffer>()
    protected closed = new Subject<void>()
    protected destroyed = new Subject<void>()
    protected loginScriptProcessor: LoginScriptProcessor | null = null
    protected reportedCWD?: string
    protected titleCWD?: string
    private initialDataBuffer: Buffer[] = []
    private initialDataBufferLength = 0
    private initialDataBufferTruncated = false
    private initialDataBufferReleased = false
    private destroyGuard = false
    private writeBarrier: (() => Promise<void>)|null = null
    private ackBarriers = new Set<() => Promise<void>>()

    get output$ (): Observable<string> { return this.output }
    get binaryOutput$ (): Observable<Buffer> { return this.binaryOutput }
    get closed$ (): Observable<void> { return this.closed }
    get destroyed$ (): Observable<void> { return this.destroyed }

    constructor (protected logger: Logger) {
        this.middleware.push(this.oscProcessor)
        this.oscProcessor.cwdReported$.subscribe(cwd => {
            this.reportedCWD = cwd
        })
        this.oscProcessor.titleCWDReported$.subscribe(cwd => {
            this.titleCWD = cwd
        })

        this.middleware.outputToTerminal$.subscribe(data => {
            if (!this.initialDataBufferReleased) {
                // Collect chunks instead of Buffer.concat per chunk (O(n^2), and unbounded
                // for a tab that is never focused). Keep only the newest output - the
                // terminal keeps just its scrollback anyway. PTY chunks start on UTF-8
                // boundaries, so dropping whole chunks from the front can't split a
                // character.
                this.initialDataBuffer.push(data)
                this.initialDataBufferLength += data.length
                while (this.initialDataBufferLength > MAX_INITIAL_DATA_BUFFER && this.initialDataBuffer.length > 1) {
                    this.initialDataBufferLength -= this.initialDataBuffer.shift()!.length
                    this.initialDataBufferTruncated = true
                }
            } else {
                this.output.next(data.toString())
                this.binaryOutput.next(data)
            }
        })

        this.middleware.outputToSession$.subscribe(data => this.write(data))
    }

    feedFromTerminal (data: Buffer): void {
        this.middleware.feedFromTerminal(data)
    }

    /**
     * Resolves once the transport accepted everything written so far.
     *
     * Middlewares that produce data faster than the transport drains it (ZMODEM
     * uploads) await this between chunks. Without it the whole payload is queued
     * at once: an SSH connection carries both the shell and the SFTP channel, so
     * that backlog starves every other operation on it. Sessions whose write
     * path already hands data off synchronously resolve immediately.
     */
    drainOutput (): Promise<void> {
        return Promise.resolve()
    }

    /**
     * Registers a barrier returning a promise that resolves once the frontend
     * has finished digesting currently queued writes (see FlowControl).
     * Subclasses pass their IPC ack callback to [[deferAck]] so main-process
     * DataQueue backpressure tracks actual xterm consumption.
     */
    setWriteBarrier (barrier: (() => Promise<void>)|null): void {
        this.writeBarrier = barrier
    }

    /**
     * Registers an additional backpressure barrier (e.g. ZMODEM disk-write
     * buffering) that delays IPC ACKs independently of the terminal frontend.
     * Returns a disposer function.
     */
    registerAckBarrier (barrier: () => Promise<void>): () => void {
        this.ackBarriers.add(barrier)
        return () => {
            this.ackBarriers.delete(barrier)
        }
    }

    protected deferAck (ack: () => void): void {
        const waits: Promise<void>[] = []
        if (this.initialDataBufferReleased && this.writeBarrier) {
            waits.push(this.writeBarrier())
        }
        for (const barrier of this.ackBarriers) {
            waits.push(barrier())
        }
        if (!waits.length) {
            ack()
            return
        }
        if (waits.length === 1) {
            void waits[0].then(ack, ack)
            return
        }
        void Promise.all(waits).then(() => ack(), () => ack())
    }

    protected emitOutput (data: Buffer): void {
        this.middleware.feedFromSession(data)
    }

    /** Output received by a hidden tab can move again before the first render. */
    snapshotInitialDataBuffer (): Buffer {
        return Buffer.concat([
            ...this.initialDataBufferTruncated ? [Buffer.from('\x1b[0m[... earlier output dropped ...]\r\n')] : [],
            ...this.initialDataBuffer,
        ])
    }

    /** The previous session already passed these bytes through its middleware. */
    protected restoreInitialDataBuffer (data: Buffer): void {
        if (this.initialDataBufferReleased) {
            this.output.next(data.toString())
            this.binaryOutput.next(data)
            return
        }
        this.initialDataBuffer.unshift(data)
        this.initialDataBufferLength += data.length
    }

    releaseInitialDataBuffer (): void {
        if (this.initialDataBufferReleased) {
            return
        }
        this.initialDataBufferReleased = true
        if (this.initialDataBufferTruncated) {
            this.logger.warn(`Output buffered before the terminal was shown exceeded ${MAX_INITIAL_DATA_BUFFER} bytes; older output was dropped`)
        }
        const data = this.snapshotInitialDataBuffer()
        this.initialDataBuffer = []
        this.initialDataBufferLength = 0
        this.output.next(data.toString())
        this.binaryOutput.next(data)
    }

    setLoginScriptsOptions (options: LoginScriptsOptions): void {
        const newProcessor = new LoginScriptProcessor(this.logger, options)
        if (this.loginScriptProcessor) {
            this.middleware.replace(this.loginScriptProcessor, newProcessor)
        } else {
            this.middleware.push(newProcessor)
        }
        this.loginScriptProcessor = newProcessor
    }

    async destroy (): Promise<void> {
        // closed$ subscribers can call destroy() again synchronously - closing a local tab
        // runs LocalTerminalTabComponent.ngOnDestroy() -> session.destroy(). That inner call
        // used to complete destroyed$ before this call emitted it, so destroyed$ subscribers
        // (e.g. the local session's pty.unsubscribeAll()) never ran and every closed session
        // stayed reachable through its PTY IPC listeners.
        if (this.destroyGuard) {
            return
        }
        this.destroyGuard = true
        if (this.open) {
            this.logger.info('Destroying')
            this.open = false
            this.closed.next()
            this.destroyed.next()
            await this.gracefullyKillProcess()
        }
        this.middleware.close()
        this.closed.complete()
        this.destroyed.complete()
        this.output.complete()
        this.binaryOutput.complete()
    }

    /**
     * Releases renderer-side session state without killing the underlying
     * main-process session — the cross-window transfer path (`keepPTYAlive`):
     * the target window re-attaches the session by id.
     */
    protected releaseRendererState (): void {
        if (this.destroyGuard) {
            return
        }
        this.destroyGuard = true
        this.open = false
        this.middleware.close()
        this.closed.next()
        this.destroyed.next()
        this.closed.complete()
        this.destroyed.complete()
        this.output.complete()
        this.binaryOutput.complete()
    }

    /**
     * The working directory the shell has already told us about (OSC 7 or its
     * window title). Synchronous and side-effect free: use it where a
     * best-effort value is enough (e.g. a recovery-token snapshot) so nothing
     * ever blocks on [[getWorkingDirectory]]'s native probe, which can take
     * seconds.
     */
    getCachedWorkingDirectory (): string|null {
        return this.reportedCWD ?? this.titleCWD ?? null
    }

    abstract start (options: unknown): Promise<void>
    abstract resize (columns: number, rows: number): void
    abstract write (data: Buffer): void
    abstract kill (signal?: string): void
    abstract gracefullyKillProcess (): Promise<void>
    abstract supportsWorkingDirectory (): boolean
    abstract getWorkingDirectory (): Promise<string|null>
}
