/**
 * Shared renderer-backpressure queue for main-process data streams.
 *
 * Data is buffered and released in bounded chunks while the unacked in-flight
 * window stays under `maxInFlight`; beyond that, producers hold back until the
 * renderer acks. The optional `pause`/`resume` hooks let a native producer
 * (node-pty) participate in the same flow control.
 */
export interface DataQueueOptions {
    /** Maximum bytes emitted to the renderer in one chunk. */
    maxChunk?: number
    /** Maximum unacked bytes before the producer is paused. */
    maxInFlight?: number
    /** Optional hard cap on buffered backlog for producers that cannot pause. */
    maxBufferBytes?: number
    pause?: () => void
    resume?: () => void
}

export class DataQueue {
    private buffers: Buffer[] = []
    private bufferedBytes = 0
    private inFlight = 0
    private stopped = false
    private paused = false
    private deliveryPaused = false
    private drainScheduled = false
    private readonly maxChunk: number
    private readonly maxInFlight: number
    private readonly maxBufferBytes: number

    constructor (
        private onData: (data: Buffer) => void,
        private options: DataQueueOptions = {},
    ) {
        this.maxChunk = options.maxChunk ?? 1024 * 100
        this.maxInFlight = options.maxInFlight ?? this.maxChunk * 5
        this.maxBufferBytes = options.maxBufferBytes ?? Infinity
    }

    push (data: Uint8Array): void {
        if (this.stopped) {
            return
        }
        const buf = Buffer.from(data)
        this.buffers.push(buf)
        this.bufferedBytes += buf.length
        while (this.bufferedBytes > this.maxBufferBytes && this.buffers.length > 1) {
            this.bufferedBytes -= this.buffers.shift()!.length
        }
        this.maybeEmit()
    }

    ack (length: number): void {
        if (this.stopped || !Number.isFinite(length) || length <= 0) {
            return
        }
        this.inFlight = Math.max(0, this.inFlight - length)
        this.maybeEmit()
    }

    /**
     * Atomically clears `deliveryPaused` and resets `inFlight` before draining
     * so resuming a transferred connection never double-emits or drops the
     * first resumed chunk from in-flight accounting.
     */
    resumeDelivery (): void {
        if (this.stopped) {
            return
        }
        this.deliveryPaused = false
        this.inFlight = 0
        this.maybeEmit()
    }

    hasBufferedData (): boolean {
        return this.buffers.length > 0
    }

    private dequeueChunk (): Buffer {
        const buffersToSend: Buffer[] = []
        let totalLength = 0
        while (totalLength < this.maxChunk && this.buffers.length) {
            totalLength += this.buffers[0].length
            buffersToSend.push(this.buffers.shift()!)
        }
        let toSend = Buffer.concat(buffersToSend)
        if (toSend.length > this.maxChunk) {
            this.buffers.unshift(toSend.slice(this.maxChunk))
            toSend = toSend.slice(0, this.maxChunk)
        }
        this.bufferedBytes = Math.max(0, this.bufferedBytes - toSend.length)
        return toSend
    }

    /**
     * Synchronously drains all buffered bytes in bounded chunks, ignoring the
     * in-flight window. Used right before emitting a terminal `exit`/`close`
     * event so trailing output is never truncated or ordered after exit.
     */
    flush (): void {
        if (this.stopped || this.deliveryPaused) {
            return
        }
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        while (this.buffers.length && !this.stopped && !this.deliveryPaused) {
            const toSend = this.dequeueChunk()
            this.inFlight += toSend.length
            this.onData(toSend)
        }
        // If the producer was paused due to backpressure, resume it so any
        // kernel-buffered tail bytes can still drain out before close.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.paused && !this.stopped && !this.deliveryPaused) {
            this.paused = false
            this.options.resume?.()
        }
    }

    /**
     * Holds queued chunks in memory (and pauses the producer) while no renderer
     * is attached, e.g. during a cross-window live transfer gap, so bytes are
     * buffered rather than emitted into an empty attacher set and lost.
     */
    setDeliveryPaused (paused: boolean): void {
        if (this.stopped || this.deliveryPaused === paused) {
            return
        }
        this.deliveryPaused = paused
        if (paused) {
            if (!this.paused) {
                this.paused = true
                this.options.pause?.()
            }
            return
        }
        this.maybeEmit()
    }

    stop (): void {
        this.stopped = true
        this.buffers = []
        this.bufferedBytes = 0
    }

    private maybeEmit (): void {
        if (this.stopped || this.deliveryPaused) {
            return
        }
        if (this.inFlight > this.maxInFlight) {
            if (!this.paused) {
                this.paused = true
                this.options.pause?.()
            }
            return
        }
        // Hysteresis: resume the upstream producer once the queue is drained or
        // in-flight falls to half the window, preventing pause/resume thrashing
        // on every single ACK under sustained throughput.
        if (this.paused && (!this.buffers.length || this.inFlight <= this.maxInFlight / 2)) {
            this.paused = false
            this.options.resume?.()
        }
        if (!this.buffers.length) {
            return
        }

        const toSend = this.dequeueChunk()
        this.inFlight += toSend.length
        this.onData(toSend)

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.stopped) {
            return
        }
        if (this.inFlight > this.maxInFlight) {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (!this.paused) {
                this.paused = true
                this.options.pause?.()
            }
            return
        }

        // Always let the next tick observe the window, deduplicated so rapid
        // push/ack bursts never stack parallel drain loops.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.buffers.length && !this.drainScheduled && !this.deliveryPaused) {
            this.drainScheduled = true
            setImmediate(() => {
                this.drainScheduled = false
                this.maybeEmit()
            })
        }
    }
}
