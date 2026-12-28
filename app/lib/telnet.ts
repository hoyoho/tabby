import * as net from 'net'
import { v4 as uuidv4 } from 'uuid'
import { ipcMain } from 'electron'
import { Application } from './app'
import { HostedConnection, registerHostedConnectionEndpoints, dropWindowClaims, destroyAllConnections } from './hostedConnection'
import { DataQueue } from './dataQueue'

/**
 * Main-process host for one live telnet TCP connection. The renderer only
 * ever sees this through IPC events (`telnet:<id>:*`), mirroring how local
 * PTYs are hosted in `pty.ts`.
 */
class TelnetConnection extends HostedConnection {
    private socket: net.Socket
    private remoteClosed = false
    // Pause/resume the TCP socket when the renderer's in-flight window fills so
    // backpressure reaches the kernel buffer and TCP window instead of growing
    // DataQueue's heap backlog unboundedly.
    readonly queue: DataQueue

    constructor (id: string, app: Application, host: string, port: number, initialAttacher?: number) {
        super(id, app, initialAttacher)
        this.socket = net.connect(port, host)
        this.queue = new DataQueue(data => this.emit('data', data), {
            pause: () => {
                if (!this.closed) {
                    this.socket.pause()
                }
            },
            resume: () => {
                if (!this.closed) {
                    this.socket.resume()
                }
            },
        })
        this.socket.on('connect', () => this.emit('open'))
        this.socket.on('data', data => this.queue.push(data))
        this.socket.on('error', err => this.emit('error', err.message))
        this.socket.on('close', () => {
            if (!this.attachers.size && !this.closed) {
                // Hold close while detached during a cross-window transfer gap
                // so buffered tail output and close replay once the target attaches
                // (or grace timer cleans up if abandoned).
                this.remoteClosed = true
                return
            }
            this.finalizeClose()
        })
    }

    private finalizeClose (): void {
        this.remoteClosed = false
        this.closed = true
        this.cancelGrace()
        this.queue.flush()
        this.queue.stop()
        this.emit('close')
        this.notifyClosed()
    }

    override onAttach (): void {
        this.queue.resumeDelivery()
        if (this.remoteClosed && this.attachers.size > 0) {
            this.finalizeClose()
        }
    }

    override onDetach (): void {
        this.queue.setDeliveryPaused(true)
    }

    drain (done: () => void): void {
        if (this.closed || this.socket.destroyed || !this.socket.writableNeedDrain) {
            done()
            return
        }
        let settled = false
        const finish = () => {
            if (settled) {
                return
            }
            settled = true
            this.socket.off('drain', finish)
            this.socket.off('close', finish)
            this.socket.off('error', finish)
            done()
        }
        this.socket.once('drain', finish)
        this.socket.once('close', finish)
        this.socket.once('error', finish)
    }

    protected readonly protocol = 'telnet'

    protected doWrite (data: Buffer): void {
        this.socket.write(data)
    }

    protected doDestroy (): void {
        const alreadyClosed = this.remoteClosed || this.socket.destroyed
        this.remoteClosed = false
        this.queue.stop()
        try {
            this.socket.destroy()
        } catch {
            this.notifyClosed()
            return
        }
        if (alreadyClosed) {
            this.notifyClosed()
        }
    }
}

export class TelnetManager {
    private connections: Record<string, TelnetConnection|undefined> = Object.create(null)

    init (app: Application): void {
        ipcMain.on('telnet:spawn', (event, host, port) => {
            const id = uuidv4().toString()
            event.returnValue = id
            try {
                const conn = new TelnetConnection(id, app, host, port, event.sender.id)
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                conn.bindCleanup(() => delete this.connections[id])
                this.connections[id] = conn
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err)
                setImmediate(() => app.sendToWebContents([event.sender.id], `telnet:${id}:error`, message))
            }
        })

        registerHostedConnectionEndpoints('telnet', this.connections)

        ipcMain.on('telnet:ack', (_event, id, length) => {
            this.connections[id]?.queue.ack(length)
        })

        ipcMain.on('telnet:drain', (event, id, token) => {
            const reply = () => {
                if (!event.sender.isDestroyed()) {
                    event.sender.send(`telnet:${id}:drained`, token)
                }
            }
            const conn = this.connections[id]
            if (conn) {
                conn.drain(reply)
            } else {
                reply()
            }
        })
    }

    /** Drops one window's claims; abandoned connections die after the grace period. */
    windowClosed (webContentsId: number): void {
        dropWindowClaims(this.connections, webContentsId)
    }

    destroyAll (): void {
        destroyAllConnections(this.connections)
    }
}
