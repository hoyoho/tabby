import colors from 'ansi-colors'
import * as ZModem from 'zmodem.js'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import { Observable, Subject, filter } from 'rxjs'
import { EnvironmentInjector, inject, Injectable } from '@angular/core'
import { TerminalDecorator } from '../api/decorator'
import { BaseTerminalTabComponent } from '../api/baseTerminalTab.component'
import { SessionMiddleware } from '../api/middleware'
import { BaseSession } from '../session'
import { DirectoryUpload, FileUpload, LogService, Logger, NotificationsService, PlatformService, TranslateService } from 'tabby-core'

const SPACER = '            '
const ANSI_ESCAPE_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g

/**
 * Sanitizes an untrusted remote ZMODEM filename to a safe single basename:
 * strips ANSI/OSC escapes and control chars, removes drive/directory prefixes
 * (preventing path traversal and Windows UNC SMB probes in Save dialogs), and
 * rejects `.`, `..`, or empty names.
 */
export function sanitizeZModemFileName (rawName: unknown): string {
    const stripped = String(rawName ?? '')
        .replace(ANSI_ESCAPE_RE, '')
        .replace(/[\x00-\x1f\x7f-\x9f]/g, '')
        .replace(/\\/g, '/')
    const segments = stripped.split('/').filter(Boolean)
    let base = segments.length ? segments[segments.length - 1] : ''
    // Strip Windows drive prefix (e.g. "C:foo.txt") and forbidden path characters.
    base = base.replace(/^[a-zA-Z]:/, '').replace(/[:*?"<>|]/g, '_').trim()
    if (!base || base === '.' || base === '..') {
        return 'download'
    }
    return base
}
/** How long to wait for the remote `rz` to emit its ZMODEM header. */
const UPLOAD_START_TIMEOUT = 10_000
/**
 * Bytes the sender may queue before waiting for the transport to accept them.
 * Small enough that SFTP requests on the same SSH connection never wait long,
 * large enough to keep a high-latency link busy.
 */
const UPLOAD_WINDOW = 256 * 1024
/**
 * Disk-write backpressure watermarks for ZMODEM downloads. When un-flushed
 * chunks queued for disk reach the high watermark, deferAck() holds main-process
 * DataQueue ACKs until writes drain below the low watermark.
 */
const RECEIVE_HIGH_WATERMARK = 1024 * 1024
const RECEIVE_LOW_WATERMARK = 256 * 1024
/**
 * How long an upload may sit without the transport accepting data, or without
 * the peer answering a protocol handshake. ZMODEM's sender is a firehose with
 * no per-packet acknowledgements, so silence is the only signal that a
 * transfer has died.
 */
const TRANSFER_STALL_TIMEOUT = 30_000

function formatProgressPercent (completed: number, total: number): string {
    const percent = total > 0 ? Math.min(100, Math.round(100 * completed / total)) : 100
    return percent.toString().padStart(3, ' ')
}

class ZModemMiddleware extends SessionMiddleware {
    private sentry: ZModem.Sentry
    private isActive = false
    private detecting = false
    private detectionGeneration = 0
    private pendingDetection: any = null
    private logger: Logger
    private activeSession: any = null
    private cancelEvent: Observable<any>

    // While non-null, terminal output is buffered here instead of being sent
    // straight to the terminal. Used to hold back a receive session's trailing
    // bytes (the shell prompt redrawn after sz exits) until after the final
    // "Received"/"Complete" messages have been printed, so the prompt is not
    // overwritten by showMessage()'s leading "\r".
    private trailingBuffer: Buffer[] | null = null

    /**
     * Files a local drag-and-drop asked to upload. Set before `rz` is typed
     * into the shell, consumed by the next ZMODEM detection. This is what
     * lets the drop bypass the usual "Accept a ZMODEM session?" prompt and the
     * native file picker.
     */
    private pendingUpload: FileUpload[] | null = null
    private pendingUploadTimer: ReturnType<typeof setTimeout> | null = null
    private closed = false
    private closeListeners = new Set<() => void>()
    private sessionAbort$ = new Subject<void>()

    private flushTrailingBuffer () {
        const buffered = this.trailingBuffer
        this.trailingBuffer = null
        if (!buffered?.length) {
            return
        }
        for (const chunk of buffered) {
            this.outputToTerminal.next(chunk)
        }
    }

    /**
     * Starts an upload the user requested by dropping files onto the terminal.
     *
     * Types `rz` into the shell and holds the files until the remote receiver
     * announces itself. The terminal-side caller already rejects full-screen
     * programs, where `rz` would be delivered to the foreground app instead of
     * a shell.
     */
    queueUpload (uploads: FileUpload[]): void {
        if (!uploads.length) {
            return
        }
        if (this.closed || this.detecting || !!this.pendingUpload || !!this.activeSession || this.isActive) {
            if (!this.closed) {
                this.notifications.notice(this.translate.instant(_('A ZMODEM upload is already in progress')))
            }
            for (const upload of uploads) {
                upload.cancel()
            }
            return
        }

        this.pendingUpload = uploads
        this.pendingUploadTimer = setTimeout(
            () => this.cancelPendingUpload(),
            UPLOAD_START_TIMEOUT,
        )

        this.showMessage(colors.bgBlue.black(' ZMODEM ') + ` Sending ${uploads.length} file(s) with rz`)
        // Kill a half-typed command first. Both readline and the canonical TTY
        // driver treat ^U as kill-line, so dropping onto a shell cannot turn
        // "cd /tmp" into "cd /tmprz". `-y` makes an existing remote file get
        // overwritten instead of skipped, which is what a drop implies.
        this.outputToSession.next(Buffer.from('\x15rz -y\r'))
    }

    /** Consumes the drop request that a detection just answered. */
    private takePendingUpload (): FileUpload[] | null {
        if (this.pendingUploadTimer) {
            clearTimeout(this.pendingUploadTimer)
            this.pendingUploadTimer = null
        }
        const uploads = this.pendingUpload
        this.pendingUpload = null
        return uploads
    }

    private cancelPendingUpload (): void {
        if (!this.pendingUpload) {
            return
        }
        if (this.pendingUploadTimer) {
            clearTimeout(this.pendingUploadTimer)
            this.pendingUploadTimer = null
        }
        const uploads = this.pendingUpload
        this.pendingUpload = null
        // The remote shell already reports its own `rz: command not found`, so
        // keep this out of the terminal and surface it as a toast instead. By
        // the time it fires the user may be running something else.
        this.logger.warn('rz did not start before the upload timeout; is lrzsz installed on the remote host?')
        this.notifications.error(this.translate.instant(_('ZMODEM upload did not start. Is lrzsz installed on the remote host?')))
        for (const upload of uploads) {
            upload.cancel()
        }
    }

    close (): void {
        this.closed = true
        if (this.pendingUploadTimer) {
            clearTimeout(this.pendingUploadTimer)
            this.pendingUploadTimer = null
        }
        for (const upload of this.pendingUpload ?? []) {
            upload.cancel()
        }
        this.pendingUpload = null
        for (const listener of [...this.closeListeners]) {
            listener()
        }
        this.closeListeners.clear()
        try {
            this.activeSession?.abort()
        } catch { }
        this.activeSession = null
        this.isActive = false
        this.sessionAbort$.next()
        this.sessionAbort$.complete()
        super.close()
    }

    private onMiddlewareClose (fn: () => void): () => void {
        if (this.closed) {
            fn()
            return () => undefined
        }
        this.closeListeners.add(fn)
        return () => this.closeListeners.delete(fn)
    }

    private log = inject(LogService)
    private translate = inject(TranslateService)
    private platform = inject(PlatformService)
    private notifications = inject(NotificationsService)

    constructor (private session: BaseSession) {
        super()
        this.cancelEvent = this.outputToSession$.pipe(filter(x => x.length === 1 && x[0] === 3))

        this.logger = this.log.create('zmodem')
        this.sentry = new ZModem.Sentry({
            // to_terminal is zmodem.js' single terminal-output channel. It
            // receives normal passthrough data (while no session is active),
            // protocol "garbage", and crucially the trailing bytes that follow
            // a session's "OO" terminator (e.g. the shell prompt redrawn after
            // sz/rz exits). These trailing bytes are emitted synchronously from
            // within the same consume() call that fires session_end, so any
            // guard based on isActive/activeSession would drop them on platforms
            // where "OO" and the prompt arrive in the same chunk (Linux).
            // While trailingBuffer is active they are queued so the final
            // status messages can be printed first; otherwise forward directly.
            to_terminal: data => {
                if (this.trailingBuffer) {
                    this.trailingBuffer.push(Buffer.from(data))
                } else {
                    this.outputToTerminal.next(Buffer.from(data))
                }
            },
            sender: data => this.outputToSession.next(Buffer.from(data)),
            on_detect: async detection => {
                if (this.closed || this.isActive) {
                    return
                }
                const role = typeof detection.get_session_role === 'function' ? detection.get_session_role() : null
                if (this.detecting) {
                    // Peer re-sent ZRQINIT/ZRINIT while the prompt is open:
                    // only replace pendingDetection when the session role matches
                    // what the user is currently confirming.
                    const pendingRole = typeof this.pendingDetection?.get_session_role === 'function'
                        ? this.pendingDetection.get_session_role()
                        : null
                    if (!pendingRole || pendingRole === role) {
                        this.pendingDetection = detection
                    }
                    return
                }

                // Only consume a queued drag-and-drop upload when the detected
                // session is actually a send session. An inbound `sz` receive
                // session during the drop window must still show the security
                // confirmation prompt.
                const uploads = role === 'send' ? this.takePendingUpload() : null

                this.detecting = true
                this.pendingDetection = detection
                const gen = ++this.detectionGeneration
                try {
                    if (!uploads && (await this.platform.showMessageBox({
                        type: 'warning',
                        message: this.translate.instant('Accept a ZMODEM session?'),
                        detail: this.translate.instant('If you have not requested it, it could be a sign of malicious activity.'),
                        buttons: [
                            this.translate.instant('Accept'),
                            this.translate.instant('Reject'),
                        ],
                        defaultId: 1,
                        cancelId: 1,
                    })).response !== 0) {
                        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                        if (this.closed) {
                            return
                        }
                        // Accept the latest detection to get a session, then
                        // immediately abort so ZABORT frames stop remote rz/sz;
                        // fall back to deny() if the detection was retracted.
                        try {
                            const zsession = this.pendingDetection.confirm()
                            zsession.abort()
                        } catch {
                            try {
                                this.pendingDetection?.deny()
                            } catch { }
                        }
                        // Clean up terminal output after rejection
                        this.showMessage(colors.bgRed.black(' Rejected ') + ' ZMODEM session')
                        return
                    }

                    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                    if (this.closed || gen !== this.detectionGeneration) {
                        for (const upload of uploads ?? []) {
                            upload.cancel()
                        }
                        return
                    }

                    const activeDetection = this.pendingDetection
                    this.detecting = false
                    this.pendingDetection = null
                    this.isActive = true
                    await this.process(activeDetection, uploads ?? undefined)
                } finally {
                    if (gen === this.detectionGeneration) {
                        this.detecting = false
                        this.pendingDetection = null
                        this.isActive = false
                    }
                }
            },
            on_retract: () => {
                // While the confirmation dialog is open, lrzsz re-sends
                // ZRQINIT/ZRINIT every ~1-3s and retracts the prior detection;
                // ignore intermediate retracts, and never clobber an active
                // session or a closed middleware.
                if (this.detecting || this.isActive || this.closed) {
                    return
                }
                // The remote never completed a handshake the drop asked for.
                for (const upload of this.takePendingUpload() ?? []) {
                    upload.cancel()
                }
                this.showMessage('transfer cancelled')
                this.activeSession = null
                this.isActive = false
            },
        })
    }

    feedFromSession (data: Buffer): void {
        if (this.isActive || this.activeSession) {
            try {
                this.sentry.consume(data)
            } catch (e) {
                this.showMessage(colors.bgRed.black(' Error ') + ' ' + e)
                this.logger.error('protocol error', e)
                try {
                    this.activeSession?.abort()
                } catch { }
                this.activeSession = null
                this.isActive = false
                this.sessionAbort$.next()
                // Don't forward the problematic data to terminal
                return
            }
        } else {
            // No active session: sentry.consume() routes everything straight
            // back through to_terminal, so we must not output here as well or
            // the data would be duplicated. Only on a consume() failure do we
            // forward the raw data as a fallback so nothing is lost.
            try {
                this.sentry.consume(data)
            } catch (e) {
                this.logger.error('zmodem detection error', e)
                this.outputToTerminal.next(data)
            }
        }
    }

    private async process (detection, uploads?: FileUpload[]): Promise<void> {
        this.showMessage(colors.bgBlue.black(' ZMODEM ') + ' Session started')
        this.showMessage('------------------------')

        let zsession: any = null
        try {
            zsession = detection.confirm()
            this.activeSession = zsession
            this.logger.info('new session', zsession)
            if (zsession.type === 'send') {
                // Dragged files win over the native picker; both paths end up
                // in the same sender loop below.
                const transfers = uploads ?? await this.platform.startUpload({ multiple: true })
                if (this.closed || zsession.aborted?.()) {
                    for (const transfer of transfers) {
                        transfer.cancel()
                    }
                    return
                }
                let filesRemaining = transfers.length
                let sizeRemaining = transfers.reduce((a, b) => a + b.getSize(), 0)
                let completed = true
                let nextIndex = 0
                try {
                    for (; nextIndex < transfers.length; nextIndex++) {
                        const transfer = transfers[nextIndex]
                        completed = await this.sendFile(zsession, transfer, filesRemaining, sizeRemaining)
                        filesRemaining--
                        sizeRemaining -= transfer.getSize()
                        if (!completed) {
                            break
                        }
                    }
                } finally {
                    // Release any queued files left behind on cancellation or error.
                    for (const remaining of transfers.slice(nextIndex + 1)) {
                        remaining.cancel()
                    }
                }
                if (completed) {
                    let closeCanceled = false
                    let onCloseCancel: (() => void)|null = null
                    const closeCanceledPromise = new Promise<undefined>(resolve => {
                        onCloseCancel = () => resolve(undefined)
                    })
                    const closeCancelSub = this.cancelEvent.subscribe(() => {
                        closeCanceled = true
                        onCloseCancel?.()
                        try {
                            zsession.abort()
                        } catch { }
                    })
                    const releaseCloseWatcher = this.onMiddlewareClose(() => {
                        closeCanceled = true
                        onCloseCancel?.()
                    })
                    const closeAbortSub = this.sessionAbort$.subscribe(() => {
                        closeCanceled = true
                        onCloseCancel?.()
                    })
                    try {
                        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                        if (!closeCanceled && !zsession.aborted?.()) {
                            await this.awaitUploadStep(
                                zsession.close(),
                                closeCanceledPromise,
                                'the remote did not confirm the end of the session',
                            )
                        } else {
                            closeCanceled = true
                        }
                    } finally {
                        closeCancelSub.unsubscribe()
                        closeAbortSub.unsubscribe()
                        releaseCloseWatcher()
                    }
                    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                    if (closeCanceled) {
                        this.showMessage(colors.bgRed.black(' ZMODEM ') + ' Canceled')
                    } else {
                        this.showMessage(colors.bgBlue.black(' ZMODEM ') + ' Complete')
                    }
                }
            } else {
                // A drop asked for an upload, but the remote started a receive
                // session instead. Its files cannot ride on this transfer, so
                // release their streams rather than leaving them pending.
                for (const upload of uploads ?? []) {
                    upload.cancel()
                }
                await this.receiveSession(zsession)
            }
        } catch (error) {
            if (!zsession) {
                for (const upload of uploads ?? []) {
                    upload.cancel()
                }
            }
            this.logger.error('ZMODEM session error', error)
            const message = error instanceof Error ? error.message : String(error)
            this.showMessage(colors.bgRed.black(' ZMODEM ') + ` Session failed: ${message}`)
            try {
                zsession?.abort()
            } catch { }
        } finally {
            if (this.activeSession === zsession) {
                this.activeSession = null

                // Safety net: if an error left bytes buffered (e.g. session_end
                // started buffering but the flush above was skipped), release them
                // so terminal output is never permanently swallowed.
                if (this.trailingBuffer) {
                    this.flushTrailingBuffer()
                }
            }
        }
    }

    private async receiveSession (zsession: any): Promise<void> {
        const pendingReceives: Promise<boolean>[] = []
        let resolveSessionEnd: (() => void)|null = null
        let receiveCanceled = false
        let receiveTimedOut = false
        let receiveAborted = false
        let stallTimer: ReturnType<typeof setTimeout>|null = null
        let stallPausedCount = 0
        const clearStallTimer = () => {
            if (stallTimer) {
                clearTimeout(stallTimer)
                stallTimer = null
            }
        }
        const armStallTimer = () => {
            clearStallTimer()
            if (stallPausedCount > 0 || receiveCanceled || receiveAborted || receiveTimedOut) {
                return
            }
            stallTimer = setTimeout(() => {
                stallTimer = null
                receiveTimedOut = true
                try { zsession.abort() } catch { }
                resolveSessionEnd?.()
            }, TRANSFER_STALL_TIMEOUT)
        }
        const pauseStallTimer = () => {
            stallPausedCount++
            clearStallTimer()
        }
        const resumeStallTimer = () => {
            stallPausedCount = Math.max(0, stallPausedCount - 1)
            if (stallPausedCount === 0) {
                armStallTimer()
            }
        }
        const sessionEndPromise = new Promise<void>(resolve => {
            resolveSessionEnd = resolve
            zsession.on('session_end', () => {
                // Only buffer trailing bytes on a clean end-of-session so an
                // abort while a Save dialog is open never swallows terminal
                // output indefinitely.
                if (!this.closed && !receiveCanceled && !receiveTimedOut && !receiveAborted && !zsession.aborted?.()) {
                    this.trailingBuffer = []
                }
                resolve()
            })
        })
        const releaseCloseWatcher = this.onMiddlewareClose(() => resolveSessionEnd?.())
        const receiveCancelSub = this.cancelEvent.subscribe(() => {
            receiveCanceled = true
            try { zsession.abort() } catch { }
            resolveSessionEnd?.()
        })
        const receiveAbortSub = this.sessionAbort$.subscribe(() => {
            receiveAborted = true
            resolveSessionEnd?.()
        })
        zsession.on('offer', xfer => {
            armStallTimer()
            pendingReceives.push(this.receiveFile(xfer, zsession, sessionEndPromise, {
                onActivity: armStallTimer,
                pauseStallTimer,
                resumeStallTimer,
                isAborted: () => this.closed || receiveCanceled || receiveAborted || receiveTimedOut,
            }))
        })

        armStallTimer()
        zsession.start()

        try {
            await sessionEndPromise
            clearStallTimer()
            // On cancel/abort/timeout/close, do not block teardown behind a
            // native OS Save dialog — release terminal output immediately and
            // let dialog-blocked receiveFile() calls self-cancel on return.
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            const interrupted = this.closed || receiveCanceled || receiveTimedOut || receiveAborted || Boolean(zsession.aborted?.())
            const receiveResults = interrupted ? [] : await Promise.all(pendingReceives)

            if (!this.closed) {
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (receiveCanceled) {
                    this.showMessage(colors.bgRed.black(' ZMODEM ') + ' Canceled')
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                } else if (receiveTimedOut) {
                    this.showMessage(colors.bgRed.black(' ZMODEM ') + ' Timed out waiting for remote')
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                } else if (receiveAborted || interrupted || !receiveResults.every(Boolean)) {
                    this.showMessage(colors.bgRed.black(' ZMODEM ') + ' Failed')
                } else {
                    this.showMessage(colors.bgBlue.black(' ZMODEM ') + ' Complete')
                }
                this.flushTrailingBuffer()
            }
        } finally {
            clearStallTimer()
            receiveCancelSub.unsubscribe()
            receiveAbortSub.unsubscribe()
            releaseCloseWatcher()
        }
    }

    private async receiveFile (
        xfer: any,
        zsession: any,
        sessionEndPromise: Promise<void>,
        hooks?: { onActivity: () => void, pauseStallTimer: () => void, resumeStallTimer: () => void, isAborted: () => boolean },
    ): Promise<boolean> {
        const details: {
            name: string,
            size: number,
        } = xfer.get_details()
        const safeName = sanitizeZModemFileName(details.name)
        this.showMessage(colors.bgYellow.black(' Offered ') + ' ' + safeName, true)
        this.logger.info('offered', xfer)

        hooks?.pauseStallTimer()
        let transfer: Awaited<ReturnType<PlatformService['startDownload']>> = null
        try {
            transfer = await this.platform.startDownload(safeName, 0o644, details.size)
        } catch (err) {
            this.logger.error('Failed to start ZMODEM download', err)
            this.showMessage(colors.bgRed.black(' Error ') + ' ' + safeName)
            try { xfer.skip() } catch { }
            return false
        } finally {
            hooks?.resumeStallTimer()
        }
        if (!transfer) {
            this.showMessage(colors.bgRed.black(' Rejected ') + ' ' + safeName)
            try { xfer.skip() } catch { }
            return true
        }
        const activeTransfer = transfer
        if (this.closed || hooks?.isAborted()) {
            activeTransfer.cancel()
            try { zsession._skip() } catch { }
            return false
        }

        let canceled = false
        let onCancel: (() => void)|null = null
        const canceledPromise = new Promise<undefined>(resolve => {
            onCancel = () => resolve(undefined)
        })
        let onWriteError: (() => void)|null = null
        const writeErrorPromise = new Promise<undefined>(resolve => {
            onWriteError = () => resolve(undefined)
        })
        let writeQueue: Promise<void> = Promise.resolve()
        let writeError: unknown = null
        let acceptSettled = false
        let abortedBySessionEnd = false
        let receivedBytes = 0
        let lastUpdateTime = 0
        let queuedWriteBytes = 0
        let drainPromise: Promise<void>|null = null
        let resolveDrain: (() => void)|null = null
        const releaseBackpressure = () => {
            const resolve = resolveDrain
            resolveDrain = null
            drainPromise = null
            resolve?.()
        }
        const cancelTransfer = (sendSkip: boolean) => {
            if (canceled) {
                return
            }
            canceled = true
            releaseBackpressure()
            onCancel?.()
            if (sendSkip && !acceptSettled) {
                try {
                    zsession._skip()
                } catch { }
            }
        }
        // Ctrl+C is already handled at the session level by receiveSession()
        // via zsession.abort() (ZABORT); do not send a redundant ZSKIP after it.
        const cancelSubscription = this.cancelEvent.subscribe(() => {
            cancelTransfer(false)
        })
        const unregisterAckBarrier = this.session.registerAckBarrier(() => drainPromise ?? Promise.resolve())

        try {
            const acceptPromise = xfer.accept({
                on_input: chunk => {
                    if (canceled || writeError) {
                        return
                    }
                    if (activeTransfer.isCancelled()) {
                        cancelTransfer(true)
                        return
                    }
                    hooks?.onActivity()

                    receivedBytes += chunk.length
                    const now = Date.now()
                    if (now - lastUpdateTime > 500) {
                        lastUpdateTime = now
                        const percentStr = formatProgressPercent(receivedBytes, details.size)
                        this.showMessage(colors.bgYellow.black(` ${percentStr}% `) + ' ' + safeName, true)
                    }

                    const buf = Buffer.from(chunk)
                    queuedWriteBytes += buf.length
                    if (queuedWriteBytes >= RECEIVE_HIGH_WATERMARK && !drainPromise) {
                        drainPromise = new Promise<void>(resolve => {
                            resolveDrain = resolve
                        })
                    }

                    writeQueue = writeQueue
                        .then(async () => {
                            try {
                                if (canceled || writeError) {
                                    return
                                }
                                if (activeTransfer.isCancelled()) {
                                    cancelTransfer(true)
                                    return
                                }
                                await activeTransfer.write(buf)
                            } finally {
                                queuedWriteBytes = Math.max(0, queuedWriteBytes - buf.length)
                                if (queuedWriteBytes <= RECEIVE_LOW_WATERMARK) {
                                    releaseBackpressure()
                                }
                            }
                        })
                        .catch(err => {
                            releaseBackpressure()
                            if (!writeError) {
                                writeError = err
                                // Only skip if this file is still active on the
                                // wire; an async disk error after ZEOF must not
                                // skip the next offered file in the session.
                                if (!acceptSettled) {
                                    try {
                                        zsession._skip()
                                    } catch { }
                                }
                                // Break out of Promise.race immediately because
                                // zsession._skip() does not settle xfer.accept().
                                onWriteError?.()
                            }
                            this.logger.error('Zmodem write error', err)
                        })
                },
            })
            // If user cancellation or a mid-file protocol abort wins the race,
            // a late rejection from acceptPromise must not go unhandled.
            acceptPromise.catch(() => undefined)

            const trackedAccept = acceptPromise.then(() => { acceptSettled = true })
            // Yield a macrotask after session_end so a normal ZEOF completion
            // resolves trackedAccept first; only an aborted mid-file transfer
            // leaves acceptSettled false and breaks out here.
            const abortedByEnd = sessionEndPromise.then(() => new Promise<void>(resolve => setImmediate(() => {
                if (!acceptSettled) {
                    abortedBySessionEnd = true
                }
                resolve()
            })))

            await Promise.race([
                trackedAccept,
                canceledPromise,
                writeErrorPromise,
                abortedByEnd,
            ])

            releaseBackpressure()
            await writeQueue

            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (canceled || activeTransfer.isCancelled()) {
                activeTransfer.cancel()
                this.showMessage(colors.bgRed.black(' Canceled ') + ' ' + safeName)
                return false
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            } else if (writeError || abortedBySessionEnd) {
                activeTransfer.cancel()
                this.showMessage(colors.bgRed.black(' Error ') + ' ' + safeName)
                return false
            } else {
                activeTransfer.close()
                this.showMessage(colors.bgGreen.black(' Received ') + ' ' + safeName)
                return true
            }
        } catch {
            releaseBackpressure()
            await writeQueue
            activeTransfer.cancel()
            this.showMessage(colors.bgRed.black(' Error ') + ' ' + safeName)
            return false
        } finally {
            releaseBackpressure()
            unregisterAckBarrier()
            cancelSubscription.unsubscribe()
        }
    }

    /**
     * Sends one file. Returns false when the user cancelled, in which case the
     * session has already been aborted and must not be closed as if complete.
     */
    private async sendFile (zsession, transfer: FileUpload, filesRemaining, sizeRemaining): Promise<boolean> {
        const offer = {
            name: transfer.getName(),
            size: transfer.getSize(),
            mode: transfer.getMode(),
            files_remaining: filesRemaining,
            bytes_remaining: sizeRemaining,
        }
        this.logger.info('offering', offer)
        this.showMessage(colors.bgYellow.black(' Offered ') + ' ' + offer.name, true)

        let transferSettled = false
        let canceled = false
        let onCancel: (() => void)|null = null
        const canceledPromise = new Promise<undefined>(resolve => {
            onCancel = () => resolve(undefined)
        })
        const cancelSubscription = this.cancelEvent.subscribe(() => {
            canceled = true
            onCancel?.()
            // ^C is also on its way to the remote, but the local firehose would
            // keep queueing file bytes until rz reacts. Abort locally so the
            // sender stops and the connection is released immediately.
            try {
                zsession.abort()
            } catch { }
        })
        const releaseCloseWatcher = this.onMiddlewareClose(() => {
            canceled = true
            onCancel?.()
        })
        const sendAbortSub = this.sessionAbort$.subscribe(() => {
            canceled = true
            onCancel?.()
        })

        try {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (canceled || this.closed || zsession.aborted?.()) {
                transferSettled = true
                transfer.cancel()
                this.showMessage(colors.bgRed.black(' Canceled ') + ' ' + offer.name)
                return false
            }
            const xfer = await this.awaitUploadStep<any>(
                zsession.send_offer(offer),
                canceledPromise,
                'rz did not respond to the file offer',
            )
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (canceled) {
                transferSettled = true
                transfer.cancel()
                this.showMessage(colors.bgRed.black(' Canceled ') + ' ' + offer.name)
                return false
            }
            if (!xfer) {
                transferSettled = true
                transfer.cancel()
                this.showMessage(colors.bgRed.black(' Rejected ') + ' ' + offer.name)
                this.logger.warn('rejected by the other side')
                return true
            }

            let unflushed = 0
            while (!canceled) {
                if (transfer.isCancelled()) {
                    canceled = true
                    try { zsession.abort() } catch { }
                    break
                }
                const chunk = await transfer.read()
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (canceled || transfer.isCancelled() || !chunk.length) {
                    if (transfer.isCancelled()) {
                        canceled = true
                        try { zsession.abort() } catch { }
                    }
                    break
                }

                // ZMODEM's send() is synchronous and the receiver never
                // acknowledges file data (CANOVIO), so pacing has to come from
                // the transport. Waiting once per window keeps the SSH
                // connection's write queue short, which is what lets the SFTP
                // channel sharing that connection stay responsive.
                xfer.send(chunk)
                unflushed += chunk.length
                if (unflushed >= UPLOAD_WINDOW) {
                    await this.awaitUploadStep(
                        this.session.drainOutput(),
                        canceledPromise,
                        'the connection stopped accepting data',
                    )
                    unflushed = 0
                }

                this.showMessage(colors.bgYellow.black(` ${formatProgressPercent(transfer.getCompletedBytes(), offer.size)}% `) + offer.name, true)
            }

            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (canceled) {
                transferSettled = true
                transfer.cancel()
                this.showMessage(colors.bgRed.black(' Canceled ') + ' ' + offer.name)
                return false
            }

            transferSettled = true
            transfer.close()

            // end() writes the last subpacket and ZEOF synchronously, then
            // resolves once the receiver answers; a receiver that stops reading
            // leaves it pending forever, which is the only failure signal
            // ZMODEM offers.
            await this.awaitUploadStep(
                xfer.end(),
                canceledPromise,
                'rz stopped acknowledging the end of the file',
            )
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (canceled) {
                this.showMessage(colors.bgRed.black(' Canceled ') + ' ' + offer.name)
                return false
            }

            this.showMessage(colors.bgGreen.black(' Sent ') + ' ' + offer.name)
            return true
        } finally {
            cancelSubscription.unsubscribe()
            sendAbortSub.unsubscribe()
            releaseCloseWatcher()
            if (!transferSettled) {
                transfer.cancel()
            }
        }
    }

    /**
     * Waits for an upload handshake or transport drain with both a stall
     * timeout and immediate Ctrl+C cancellation.
     */
    private async awaitUploadStep<T> (
        promise: Promise<T>,
        canceledPromise: Promise<undefined>,
        timeoutMessage: string,
    ): Promise<T | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined = undefined
        promise.catch(() => undefined)
        const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(timeoutMessage)), TRANSFER_STALL_TIMEOUT)
        })
        try {
            return await Promise.race([promise, timeout, canceledPromise])
        } finally {
            clearTimeout(timer)
        }
    }

    private showMessage (msg: string, overwrite = false) {
        this.outputToTerminal.next(Buffer.from(`\r${msg}${SPACER}`))
        if (!overwrite) {
            this.outputToTerminal.next(Buffer.from('\r\n'))
        }
    }
}

/**
 * Flattens a drag-and-drop tree into the flat file list a ZMODEM sender can
 * offer. Directories keep no structure: rz writes every file into the remote
 * working directory.
 */
function collectFileUploads (root: DirectoryUpload): FileUpload[] {
    const files: FileUpload[] = []
    const walk = (entry: FileUpload|DirectoryUpload) => {
        if (entry instanceof DirectoryUpload) {
            for (const child of entry.getChildrens()) {
                walk(child)
            }
        } else {
            files.push(entry)
        }
    }
    for (const child of root.getChildrens()) {
        walk(child)
    }
    return files
}

/** @hidden */
@Injectable()
export class ZModemDecorator extends TerminalDecorator {
    #injector = inject(EnvironmentInjector)
    private platform = inject(PlatformService)
    private notifications = inject(NotificationsService)
    private translate = inject(TranslateService)
    private middlewares = new Map<BaseTerminalTabComponent<any>, ZModemMiddleware>()
    private attachedSessions = new WeakMap<BaseSession, ZModemMiddleware>()
    private attachTimers = new Map<BaseTerminalTabComponent<any>, ReturnType<typeof setTimeout>>()

    attach (terminal: BaseTerminalTabComponent<any>): void {
        const timer = setTimeout(() => {
            this.attachTimers.delete(terminal)
            // The tab may have been destroyed between attach() and this timer;
            // adding subscriptions then would leave them registered forever.
            const frontend = terminal.frontend
            if (!frontend) {
                return
            }
            this.attachToSession(terminal)
            this.subscribeUntilDetached(terminal, terminal.sessionChanged$.subscribe(() => {
                this.attachToSession(terminal)
            }))

            this.subscribeUntilDetached(terminal, frontend.dragOver$.subscribe(event => this.onDragOver(event)))
            this.subscribeUntilDetached(terminal, frontend.drop$.subscribe(event => {
                void this.onDrop(terminal, event)
            }))
        })
        this.attachTimers.set(terminal, timer)
    }

    detach (terminal: BaseTerminalTabComponent<any>): void {
        const timer = this.attachTimers.get(terminal)
        if (timer) {
            clearTimeout(timer)
            this.attachTimers.delete(terminal)
        }
        this.middlewares.delete(terminal)
        super.detach(terminal)
    }

    private attachToSession (terminal: BaseTerminalTabComponent<any>) {
        const session = terminal.session
        if (!session) {
            this.middlewares.delete(terminal)
            return
        }
        const existing = this.attachedSessions.get(session)
        if (existing) {
            this.middlewares.set(terminal, existing)
            return
        }
        const middleware = this.#injector.runInContext(() => new ZModemMiddleware(session))
        this.attachedSessions.set(session, middleware)
        this.middlewares.set(terminal, middleware)
        session.middleware.unshift(middleware)
    }

    private onDragOver (event: DragEvent): void {
        const dataTransfer = event.dataTransfer
        // Internal tab/workspace drags carry their own MIME type, not 'Files'.
        if (!dataTransfer?.types.includes('Files')) {
            return
        }
        event.preventDefault()
        dataTransfer.dropEffect = 'copy'
    }

    private async onDrop (terminal: BaseTerminalTabComponent<any>, event: DragEvent): Promise<void> {
        const dataTransfer = event.dataTransfer
        if (!dataTransfer?.files.length) {
            return
        }

        // Plain drops keep pasting the quoted path (PathDropDecorator in
        // tabby-electron). Ctrl+drop is the opt-in ZMODEM upload gesture, so
        // the two decorators never act on the same drop.
        if (!event.ctrlKey) {
            return
        }

        event.preventDefault()
        event.stopPropagation()

        if (!terminal.session?.open) {
            return
        }
        // Reachable only for Ctrl+drop: a plain drop returned above and is
        // pasted as a path by PathDropDecorator, even in a full-screen program.
        if (terminal.alternateScreenActive) {
            this.notifications.error(this.translate.instant(_('Cannot send files while a full-screen program is running')))
            return
        }

        // Called synchronously before the first await: DataTransfer contents are
        // only valid for the duration of the drop event.
        const tree = await this.platform.startUploadFromDragEvent(event, true)
        const uploads = collectFileUploads(tree)
        if (!uploads.length) {
            return
        }
        const middleware = this.middlewares.get(terminal)
        if (!middleware) {
            for (const upload of uploads) {
                upload.cancel()
            }
            return
        }
        middleware.queueUpload(uploads)
    }
}
