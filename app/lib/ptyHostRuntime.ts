import type * as nodePTY from 'node-pty'
import { Subject, debounceTime } from 'rxjs'
import { UTF8Splitter } from '../../tabby-core/src/utfSplitter'
import { PTYHostCommand, PTYHostEvent } from './ptyProtocol'
import { DataQueue } from './dataQueue'
import { observePTYPid, PTYPidReporter } from './ptyPid'

type SpawnPTY = (...args: any[]) => nodePTY.IPty

class PTYDataQueue {
    private decoder = new UTF8Splitter()
    private output$ = new Subject<void>()
    private sub: import('rxjs').Subscription|null = null
    private queue: DataQueue
    private stopped = false
    private deliveryPaused = false

    constructor (private pty: nodePTY.IPty, private onData: (data: Buffer) => void) {
        this.queue = new DataQueue(data => {
            const validChunk = this.decoder.write(data)
            if (validChunk.length) {
                this.onData(validChunk)
            }
            if (data.length) {
                this.output$.next()
            }
        }, {
            pause: () => {
                if (!this.stopped) {
                    try { this.pty.pause() } catch { /* pty may have exited */ }
                }
            },
            resume: () => {
                if (!this.stopped) {
                    try { this.pty.resume() } catch { /* pty may have exited */ }
                }
            },
        })
        this.sub = this.output$.pipe(debounceTime(500)).subscribe(() => {
            // Do not flush trailing UTF-8 bytes while backpressure is still
            // holding buffered chunks in the queue — doing so would split a
            // valid multibyte sequence across a 100 KiB chunk boundary.
            if (this.stopped || this.deliveryPaused || this.queue.hasBufferedData()) {
                return
            }
            const remainder = this.decoder.flush()
            if (remainder.length) {
                this.onData(remainder)
            }
        })
    }

    push (data: Buffer) {
        this.queue.push(data)
    }

    ack (length: number) {
        this.queue.ack(length)
    }

    resetInFlight () {
        this.deliveryPaused = false
        this.queue.resumeDelivery()
        this.output$.next()
    }

    setDeliveryPaused (paused: boolean) {
        this.deliveryPaused = paused
        this.queue.setDeliveryPaused(paused)
        if (!paused) {
            this.output$.next()
        }
    }

    isDeliveryPaused (): boolean {
        return this.deliveryPaused
    }

    flush () {
        if (this.stopped || this.deliveryPaused) {
            return
        }
        this.queue.flush()
        const remainder = this.decoder.flush()
        if (remainder.length) {
            this.onData(remainder)
        }
    }

    /**
     * Tears the queue down before the PTY is killed: no more pump reads (pauses
     * are dropped), no more produces/flushes against a closing ConPTY, and no
     * late debounce delivery after teardown.
     */
    stop () {
        this.stopped = true
        this.deliveryPaused = false
        this.queue.stop()
        this.sub?.unsubscribe()
        this.sub = null
        this.output$.complete()
    }
}

/** One node-pty instance, hosted either in-process (POSIX) or in a utility process (Windows). */
class HostedPTY {
    private pty: nodePTY.IPty
    private outputQueue: PTYDataQueue
    private pidReporter: PTYPidReporter
    private lastCols = 0
    private lastRows = 0
    exited = false
    private closeReceived = false
    private killing = false
    private disposed = false
    private pendingDispose = false
    private pendingTerminalEvents: { event: string, args: any[] }[] = []
    private disposeTimer: ReturnType<typeof setTimeout>|null = null
    private disposeDeadline = Infinity

    constructor (
        private id: string,
        private send: (message: PTYHostEvent) => void,
        private onDispose: () => void,
        spawnImpl: SpawnPTY,
        ...args: any[]
    ) {
        this.pty = spawnImpl(...args)
        const spawnOptions = args[2] as { cols?: number, rows?: number } | undefined
        if (typeof spawnOptions?.cols === 'number' && spawnOptions.cols > 0 && typeof spawnOptions.rows === 'number' && spawnOptions.rows > 0) {
            this.lastCols = spawnOptions.cols
            this.lastRows = spawnOptions.rows
        }
        this.pidReporter = observePTYPid(this.pty as any, pid => {
            this.send({ t: 'spawned', id: this.id, pid })
        })

        this.outputQueue = new PTYDataQueue(this.pty, data => {
            this.emitEvent('data', data)
        })

        for (const key of ['close', 'exit']) {
            (this.pty as any).on(key, (...eventArgs: any[]) => {
                this.pidReporter.finalize()
                if (key === 'close') {
                    this.closeReceived = true
                }
                if (!this.killing && this.outputQueue.isDeliveryPaused()) {
                    // Hold exit/close alongside the buffered tail output so
                    // reset-in-flight flushes data BEFORE exit/close on the
                    // same ordered stream when the target attaches.
                    this.pendingTerminalEvents.push({ event: key, args: eventArgs })
                    if (key === 'close') {
                        this.pendingDispose = true
                        this.scheduleDispose(15_000, false, true)
                    } else {
                        this.scheduleDispose(process.platform === 'win32' ? 0 : 1000, process.platform !== 'win32')
                    }
                    return
                }
                // Drain any buffered output synchronously before signaling
                // exit/close so trailing chunks are neither truncated nor
                // delivered after the renderer has already torn the tab down.
                this.outputQueue.flush()
                this.emitEvent(key, ...eventArgs)
                if (key === 'close') {
                    this.dispose()
                } else {
                    // Windows node-pty may emit 'exit' without ever emitting 'close'.
                    // Defer briefly on POSIX so any final draining chunks flush first,
                    // emitting 'close' on timeout if node-pty never delivers one.
                    this.scheduleDispose(process.platform === 'win32' ? 0 : 1000, process.platform !== 'win32')
                }
            })
        }

        this.pty.onData(data => {
            this.pidReporter.tryReport()
            this.outputQueue.push(Buffer.from(data))
        })
        this.pty.onExit(() => {
            this.pidReporter.finalize()
            this.exited = true
        })
    }

    resize (columns: number, rows: number): void {
        if (this.exited || this.killing) {
            return
        }
        if (!(this.pty as any)._writable) {
            return
        }
        if (columns === this.lastCols && rows === this.lastRows) {
            return
        }
        try {
            this.pty.resize(columns, rows)
            this.lastCols = columns
            this.lastRows = rows
        } catch {
            // The pty may have exited between the flag check and the call
        }
    }

    write (data: Uint8Array): void {
        if (this.exited || this.killing) {
            return
        }
        if (!(this.pty as any)._writable) {
            return
        }
        try {
            this.pty.write(Buffer.from(data) as any)
        } catch {
            // pty may have just exited
        }
    }

    ackData (length: number): void {
        this.outputQueue.ack(length)
    }

    resetInFlight (): void {
        this.outputQueue.resetInFlight()
        if (this.pendingTerminalEvents.length) {
            this.outputQueue.flush()
            const pending = this.pendingTerminalEvents
            this.pendingTerminalEvents = []
            for (const item of pending) {
                this.emitEvent(item.event, ...item.args)
            }
        }
        if (this.pendingDispose) {
            this.pendingDispose = false
            this.outputQueue.flush()
            this.dispose()
        }
    }

    setDeliveryPaused (paused: boolean): void {
        if (this.exited || this.killing || this.disposed) {
            return
        }
        this.outputQueue.setDeliveryPaused(paused)
    }

    /**
     * Tears the PTY down cleanly: stop the output pump first, mark the PTY as
     * killing so no late write/resize can touch the half-closed native handle,
     * then ask node-pty to kill.
     */
    kill (signal?: string): void {
        if (this.pendingDispose || this.pendingTerminalEvents.length) {
            this.pendingDispose = false
            this.pendingTerminalEvents = []
            this.emitEvent('close')
            this.dispose()
            return
        }
        if (this.exited) {
            return
        }
        if (this.killing) {
            // Allow follow-up escalation signals (e.g. SIGKILL after SIGTERM).
            if (signal) {
                try {
                    this.pty.kill(signal)
                } catch { /* already gone */ }
            }
            return
        }
        this.killing = true
        this.outputQueue.stop()
        try {
            this.pty.kill(signal)
            // Fallback in case the child ignores the signal and never emits
            // exit/close — prevents hosts from lingering forever.
            this.scheduleDispose(5000, true)
        } catch {
            // The PTY may already be closing or kill failed; release our
            // bookkeeping so the host is not wedged waiting for an exit event.
            this.emitEvent('close')
            this.dispose()
        }
    }

    private scheduleDispose (delayMs: number, emitCloseOnTimeout = false, forceDispose = false): void {
        if (this.disposed) {
            return
        }
        const deadline = Date.now() + delayMs
        // Replace an existing timer when the new deadline is earlier, OR when
        // upgrading from a short exit-drain timer to a forced abandonment timer
        // after `close` has already been received while delivery is paused.
        if (this.disposeTimer) {
            if (!forceDispose && deadline >= this.disposeDeadline) {
                return
            }
            clearTimeout(this.disposeTimer)
            this.disposeTimer = null
        }
        this.disposeDeadline = deadline
        this.disposeTimer = setTimeout(() => {
            this.disposeTimer = null
            this.disposeDeadline = Infinity
            if (emitCloseOnTimeout && !this.disposed && !this.closeReceived) {
                if (process.platform !== 'win32' && !this.exited) {
                    try { this.pty.kill('SIGKILL') } catch { /* already gone */ }
                }
                this.closeReceived = true
                if (this.outputQueue.isDeliveryPaused() && !forceDispose) {
                    this.pendingTerminalEvents.push({ event: 'close', args: [] })
                } else {
                    this.emitEvent('close')
                }
            }
            if (!forceDispose && this.outputQueue.isDeliveryPaused()) {
                this.pendingDispose = true
                this.scheduleDispose(15_000, false, true)
                return
            }
            if (forceDispose && this.pendingTerminalEvents.length) {
                this.pendingTerminalEvents = []
                this.emitEvent('close')
            }
            this.dispose()
        }, delayMs)
        this.disposeTimer.unref()
    }

    private dispose (): void {
        if (this.disposed) {
            return
        }
        this.disposed = true
        if (this.disposeTimer) {
            clearTimeout(this.disposeTimer)
            this.disposeTimer = null
        }
        this.outputQueue.stop()
        this.onDispose()
    }

    private emitEvent (event: string, ...args: any[]): void {
        this.send({ t: 'event', id: this.id, event, args })
    }
}

/**
 * Transport-agnostic PTY session runtime shared between the Windows
 * `utilityProcess` host (`ptyHost.ts`) and the POSIX in-process main host
 * (`pty.ts`).
 */
export class PTYHostRuntime {
    private ptys = new Map<string, HostedPTY>()
    private spawnImpl: SpawnPTY|null

    constructor (
        private send: (message: PTYHostEvent) => void,
        spawnImpl?: SpawnPTY,
    ) {
        this.spawnImpl = spawnImpl ?? null
    }

    private getSpawn (): SpawnPTY {
        if (!this.spawnImpl) {
            // Lazy-require node-pty so Windows main process never loads the
            // native ConPTY binary into the main process.
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            this.spawnImpl = require('node-pty').spawn
        }
        return this.spawnImpl!
    }

    handleCommand (command: PTYHostCommand): void {
        switch (command.t) {
            case 'spawn':
                try {
                    this.ptys.set(
                        command.id,
                        new HostedPTY(
                            command.id,
                            this.send,
                            () => this.ptys.delete(command.id),
                            this.getSpawn(),
                            ...command.args,
                        ),
                    )
                } catch (err) {
                    this.send({ t: 'error', id: command.id, message: err instanceof Error ? err.message : String(err) })
                }
                break
            case 'write':
                this.ptys.get(command.id)?.write(command.data)
                break
            case 'resize':
                this.ptys.get(command.id)?.resize(command.cols, command.rows)
                break
            case 'ack':
                this.ptys.get(command.id)?.ackData(command.length)
                break
            case 'reset-in-flight':
                this.ptys.get(command.id)?.resetInFlight()
                break
            case 'pause-delivery':
                this.ptys.get(command.id)?.setDeliveryPaused(command.paused)
                break
            case 'kill':
                this.ptys.get(command.id)?.kill(command.signal)
                break
            case 'ping':
                // Liveness probe: answer on the same event loop the PTYs run on, so
                // a blocked/hung host stops answering and the main process watchdog
                // can kill and restart it.
                this.send({ t: 'pong' })
                break
            case 'console-process-list-result':
                // Handled by the Windows utilityProcess wrapper (ptyHost.ts).
                break
        }
    }

    destroyAll (): void {
        for (const pty of [...this.ptys.values()]) {
            pty.kill()
        }
    }
}
