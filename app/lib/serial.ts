import { SerialPortStream } from '@serialport/stream'
import { autoDetect } from '@serialport/bindings-cpp'
import { v4 as uuidv4 } from 'uuid'
import { ipcMain } from 'electron'
import { Application } from './app'
import { HostedConnection, registerHostedConnectionEndpoints, dropWindowClaims, destroyAllConnections } from './hostedConnection'
import { DataQueue } from './dataQueue'

export interface SerialSpawnOptions {
    port: string
    baudrate: number|null
    databits: 5|6|7|8
    stopbits: 1|1.5|2
    parity: string
    rtscts: boolean
    xon: boolean
    xoff: boolean
    xany: boolean
}

/**
 * Main-process host for one live serial port. The renderer only ever sees
 * this through IPC events (`serial:<id>:*`), mirroring how local PTYs are
 * hosted in `pty.ts`. Holding the handle in the main process also means the
 * exclusively-opened COM port survives cross-window transfers without being
 * re-opened.
 */
class SerialConnection extends HostedConnection {
    private port: SerialPortStream
    private opened = false
    private endReceived = false
    private remoteClosed = false
    readonly queue: DataQueue

    constructor (id: string, app: Application, options: SerialSpawnOptions, initialAttacher?: number) {
        super(id, app, initialAttacher)
        this.port = new SerialPortStream({
            binding: autoDetect(),
            path: options.port,
            autoOpen: false,
            baudRate: parseInt(options.baudrate as any) || 9600,
            dataBits: options.databits,
            stopBits: options.stopbits,
            parity: options.parity as 'none'|'even'|'odd'|'mark'|'space',
            rtscts: options.rtscts,
            xon: options.xon,
            xoff: options.xoff,
            xany: options.xany,
        })
        this.queue = new DataQueue(data => this.emit('data', data), {
            pause: () => {
                if (!this.closed) {
                    this.port.pause()
                }
            },
            resume: () => {
                if (!this.closed) {
                    this.port.resume()
                }
            },
        })
        this.port.on('open', () => {
            if (this.closed) {
                return
            }
            this.opened = true
            this.emit('open')
        })
        this.port.on('data', data => this.queue.push(data))
        this.port.on('end', () => {
            if (!this.attachers.size) {
                this.endReceived = true
                return
            }
            this.queue.flush()
            this.emit('end')
        })
        this.port.on('error', error => this.emit('error', error.message))
        this.port.on('close', () => {
            if (!this.attachers.size && !this.closed) {
                this.remoteClosed = true
                return
            }
            this.finalizeClose()
        })
        // Defer port.open() to the next turn so the renderer's spawnAndAwaitOpen
        // finishes registering its open/error/close listeners before a synchronous
        // open callback or error can fire.
        setImmediate(() => {
            if (this.closed) {
                return
            }
            this.port.open(error => {
                // @serialport/stream suppresses its 'error' event when an open
                // callback is supplied, so forward the failure explicitly before
                // tearing down — otherwise the renderer stays stuck on Connecting.
                if (error) {
                    this.emit('error', error.message)
                    this.destroy()
                    this.notifyClosed()
                    return
                }
                // If destroy() ran before open() completed, close the newly opened
                // COM handle immediately instead of leaking it.
                if (this.closed) {
                    this.opened = true
                    this.doDestroy()
                    this.notifyClosed()
                }
            })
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
        if (this.endReceived && this.attachers.size > 0) {
            this.endReceived = false
            this.queue.flush()
            this.emit('end')
        }
        if (this.remoteClosed && this.attachers.size > 0) {
            this.finalizeClose()
        }
    }

    drain (done: () => void): void {
        if (this.closed || this.remoteClosed || !this.opened || !this.port.isOpen || this.port.destroyed) {
            done()
            return
        }
        let settled = false
        let onWritableDrain = (): void => undefined
        const finish = (): void => {
            if (settled) {
                return
            }
            settled = true
            this.port.off('drain', onWritableDrain)
            this.port.off('close', finish)
            this.port.off('error', finish)
            done()
        }
        const runNativeDrain = (): void => {
            if (settled || this.closed || this.remoteClosed || !this.port.isOpen || this.port.destroyed) {
                finish()
                return
            }
            try {
                this.port.drain(() => finish())
            } catch {
                finish()
            }
        }
        onWritableDrain = (): void => {
            runNativeDrain()
        }
        this.port.once('close', finish)
        this.port.once('error', finish)
        if (this.port.writableNeedDrain) {
            this.port.once('drain', onWritableDrain)
        } else {
            runNativeDrain()
        }
    }

    override onDetach (): void {
        this.queue.setDeliveryPaused(true)
    }

    protected readonly protocol = 'serial'

    protected doWrite (data: Buffer): void {
        this.port.write(data)
    }

    protected doDestroy (): void {
        const alreadyClosed = this.remoteClosed || this.port.destroyed
        this.remoteClosed = false
        this.queue.stop()
        try {
            if (this.opened && !alreadyClosed) {
                this.port.close(err => {
                    if (err) {
                        this.port.destroy()
                        if (this.port.destroyed) {
                            this.notifyClosed()
                        }
                    }
                })
            } else {
                this.port.destroy()
                if (alreadyClosed) {
                    this.notifyClosed()
                }
            }
        } catch {
            this.notifyClosed()
        }
    }
}

export class SerialManager {
    private connections: Record<string, SerialConnection|undefined> = Object.create(null)

    init (app: Application): void {
        ipcMain.on('serial:spawn', (event, options: SerialSpawnOptions) => {
            const id = uuidv4().toString()
            event.returnValue = id
            try {
                const conn = new SerialConnection(id, app, options, event.sender.id)
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                conn.bindCleanup(() => delete this.connections[id])
                this.connections[id] = conn
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err)
                setImmediate(() => app.sendToWebContents([event.sender.id], `serial:${id}:error`, message))
            }
        })

        registerHostedConnectionEndpoints('serial', this.connections)

        ipcMain.on('serial:ack', (_event, id, length) => {
            this.connections[id]?.queue.ack(length)
        })

        ipcMain.on('serial:drain', (event, id, token) => {
            const reply = () => {
                if (!event.sender.isDestroyed()) {
                    event.sender.send(`serial:${id}:drained`, token)
                }
            }
            const conn = this.connections[id]
            if (conn) {
                conn.drain(reply)
            } else {
                reply()
            }
        })

        ipcMain.handle('serial:list-ports', async () => {
            const ports = await autoDetect().list()
            return ports.map(x => ({
                name: x.path,
                description: `${x.manufacturer ?? ''} ${x.serialNumber ?? ''}`.trim() || undefined,
            }))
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
