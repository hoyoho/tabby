import * as nodePTY from 'node-pty'
import { Subject, debounceTime } from 'rxjs'
import { UTF8Splitter } from '../../tabby-core/src/utfSplitter'
import { PTYHostCommand, PTYHostEvent } from './ptyProtocol'
import { DataQueue } from './dataQueue'
import { observePTYPid, PTYPidReporter } from './ptyPid'
import { installConsoleListForkIntercept } from './consoleListBridge'

/**
 * Runs node-pty inside an Electron `utilityProcess` so a native ConPTY
 * teardown crash cannot take the whole app down. The main process talks to it
 * over `process.parentPort`; see `ptyProtocol.ts` for the message shapes and
 * `pty.ts` for the main-side proxy.
 */

const port = process.parentPort

function send (message: PTYHostEvent): void {
    port.postMessage(message)
}

const pendingConsoleLists = new Map<number, (pids: number[]) => void>()
let nextConsoleListReqId = 1

if (process.platform === 'win32') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    installConsoleListForkIntercept(require('child_process'), (agentPath, pid, onResult) => {
        const reqId = nextConsoleListReqId++
        pendingConsoleLists.set(reqId, onResult)
        send({ t: 'console-process-list', reqId, agentPath, pid })
    })
}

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

/** One node-pty instance, hosted in this utility process. */
class HostedPTY {
    private pty: nodePTY.IPty
    private outputQueue: PTYDataQueue
    private pidReporter: PTYPidReporter
    exited = false
    private closeReceived = false
    private killing = false
    private disposed = false
    private pendingDispose = false
    private pendingTerminalEvents: { event: string, args: any[] }[] = []
    private disposeTimer: ReturnType<typeof setTimeout>|null = null
    private disposeDeadline = Infinity

    constructor (private id: string, private onDispose: () => void, ...args: any[]) {
        this.pty = (nodePTY as any).spawn(...args)
        this.pidReporter = observePTYPid(this.pty as any, pid => {
            send({ t: 'spawned', id: this.id, pid })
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
                    // Hold exit/close inside ptyHost alongside the buffered tail
                    // output so reset-in-flight flushes data BEFORE exit/close
                    // on the same ordered IPC stream when the target attaches.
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
        try {
            this.pty.resize(columns, rows)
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
     * Tears the PTY down in a way that minimises the native ConPTY close/monitor
     * race: stop the output pump first, mark the PTY as killing so no late
     * write/resize can touch the half-closed native handle, then ask node-pty
     * to kill. If the child already exited (or another kill beat us here), this
     * is a no-op. A crash here is contained to this utility process.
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
            // exit/close — prevents per-session hosts from lingering forever.
            this.scheduleDispose(5000, true)
        } catch {
            // The ConPTY may already be closing or kill failed; release our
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
        send({ t: 'event', id: this.id, event, args })
    }
}

const ptys = new Map<string, HostedPTY>()

port.on('message', (event: { data: PTYHostCommand }) => {
    const command = event.data
    switch (command.t) {
        case 'spawn':
            try {
                ptys.set(command.id, new HostedPTY(command.id, () => ptys.delete(command.id), ...command.args))
            } catch (err) {
                send({ t: 'error', id: command.id, message: err instanceof Error ? err.message : String(err) })
            }
            break
        case 'write':
            ptys.get(command.id)?.write(command.data)
            break
        case 'resize':
            ptys.get(command.id)?.resize(command.cols, command.rows)
            break
        case 'ack':
            ptys.get(command.id)?.ackData(command.length)
            break
        case 'reset-in-flight':
            ptys.get(command.id)?.resetInFlight()
            break
        case 'pause-delivery':
            ptys.get(command.id)?.setDeliveryPaused(command.paused)
            break
        case 'kill':
            ptys.get(command.id)?.kill(command.signal)
            break
        case 'console-process-list-result': {
            const callback = pendingConsoleLists.get(command.reqId)
            if (callback) {
                pendingConsoleLists.delete(command.reqId)
                callback(command.pids)
            }
            break
        }
        case 'ping':
            // Liveness probe: answer on the same event loop the PTYs run on, so
            // a blocked/hung host stops answering and the main process watchdog
            // can kill and restart it.
            send({ t: 'pong' })
            break
    }
})
