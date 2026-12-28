import { BehaviorSubject, filter, firstValueFrom } from 'rxjs'
import { Terminal } from '@xterm/xterm'

/**
 * Writes to an xterm instance while keeping the renderer's pending-write
 * backlog bounded. When too many large chunks are outstanding, `write()`
 * waits until the backlog drains below the low watermark.
 */
export class FlowControl {
    private blocked = false
    private disposed = false
    private blocked$ = new BehaviorSubject<boolean>(false)
    private pendingCallbacks = 0
    private lowWatermark = 5
    private highWatermark = 10
    private bytesWritten = 0
    private bytesThreshold = 1024 * 128

    constructor (private xterm: Terminal) { }

    async write (data: string): Promise<void> {
        if (this.disposed) {
            return
        }
        if (this.blocked) {
            await firstValueFrom(this.blocked$.pipe(filter(x => !x)))
        }
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.disposed) {
            return
        }
        this.bytesWritten += data.length
        if (this.bytesWritten > this.bytesThreshold) {
            this.pendingCallbacks++
            this.bytesWritten = 0
            if (!this.blocked && this.pendingCallbacks > this.highWatermark) {
                this.blocked = true
                this.blocked$.next(true)
            }
            this.xterm.write(data, () => {
                if (this.disposed) {
                    return
                }
                this.pendingCallbacks--
                if (this.blocked && this.pendingCallbacks < this.lowWatermark) {
                    this.blocked = false
                    this.blocked$.next(false)
                }
            })
        } else {
            this.xterm.write(data)
        }
    }

    dispose (): void {
        if (this.disposed) {
            return
        }
        this.disposed = true
        this.blocked = false
        this.blocked$.next(false)
        this.blocked$.complete()
    }
}
