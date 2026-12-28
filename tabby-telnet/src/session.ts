/* eslint-disable @typescript-eslint/no-unsafe-enum-comparison */
import colors from 'ansi-colors'
import stripAnsi from 'strip-ansi'
import { Injector } from '@angular/core'
import { IPCConnectionProxy, LogService, TranslateService } from 'tabby-core'
import { BaseSession, ConnectableTerminalProfile, InputProcessingOptions, InputProcessor, LoginScriptsOptions, StreamProcessingOptions, TerminalStreamProcessor } from 'tabby-terminal'
import { Subject, Observable } from 'rxjs'


const MAX_TELNET_REMAINDER = 8 * 1024

export interface TelnetProtocolState {
    telnetProtocol?: boolean
    telnetRemoteEcho?: boolean
    forceEcho?: boolean
    nawsEnabled?: boolean
}

export interface TelnetProfile extends ConnectableTerminalProfile {
    options: TelnetProfileOptions
}

export interface TelnetProfileOptions extends StreamProcessingOptions, LoginScriptsOptions {
    host: string
    port: number | null
    input: InputProcessingOptions,
}

enum TelnetCommands {
    SUBOPTION_SEND = 1,
    SUBOPTION_END = 240,
    GA = 249,
    SUBOPTION = 250,
    WILL = 251,
    WONT = 252,
    DO = 253,
    DONT = 254,
    IAC = 255,
}

enum TelnetOptions {
    ECHO = 0x1,
    AUTH_OPTIONS = 0x25,
    SUPPRESS_GO_AHEAD = 0x03,
    TERMINAL_TYPE = 0x18,
    NEGO_WINDOW_SIZE = 0x1f,
    NEGO_TERMINAL_SPEED = 0x20,
    STATUS = 0x05,
    REMOTE_FLOW_CONTROL = 0x21,
    X_DISPLAY_LOCATION = 0x23,
    NEW_ENVIRON = 0x27,
}

type TelnetSocketEvent = 'open'|'data'|'close'|'error'

/**
 * Renderer-side stand-in for the telnet TCP socket. The real socket lives in
 * the Electron main process (`app/lib/telnet.ts`); this proxy only forwards
 * IPC events, mirroring how local PTYs are accessed via `ElectronPTYProxy`.
 * The connection survives window closes/drag transfers as long as it is not
 * explicitly killed.
 */
export class TelnetSocketProxy extends IPCConnectionProxy<TelnetSocketEvent> {
    protected readonly protocol = 'telnet'

    async connect (port: number, host: string): Promise<void> {
        await this.spawnAndAwaitOpen(host, port)
    }
}

export class TelnetSession extends BaseSession {
    get serviceMessage$ (): Observable<string> { return this.serviceMessage }

    private translate: TranslateService
    private serviceMessage = new Subject<string>()
    private socket: TelnetSocketProxy|null = null
    private streamProcessor: TerminalStreamProcessor
    private streamStartTimer: ReturnType<typeof setTimeout>|null = null
    private telnetProtocol = false
    private telnetRemainder = Buffer.alloc(0)
    private lastWidth = 0
    private lastHeight = 0
    private localOptions = new Set<number>()
    private remoteOptions = new Set<number>()
    private localPending = new Set<number>()
    private remotePending = new Set<number>()
    private nawsEnabled = false
    private telnetRemoteEcho = false
    private destroying = false

    /**
     * When set, destroy() releases the underlying main-process connection
     * without killing it — the target window of a cross-window drag re-attaches
     * it by id, exactly like `keepPTYAlive` for local PTYs.
     */
    keepPTYAlive = false

    constructor (
        injector: Injector,
        public profile: TelnetProfile,
    ) {
        super(injector.get(LogService).create(`telnet-${profile.options.host}-${profile.options.port}`))
        this.translate = injector.get(TranslateService)
        this.streamProcessor = new TerminalStreamProcessor(profile.options)
        this.middleware.push(this.streamProcessor)
        this.middleware.push(new InputProcessor(profile.options.input))
        this.setLoginScriptsOptions(profile.options)
    }

    private bindProxy (socket: TelnetSocketProxy): void {
        socket.on('error', err => {
            this.emitServiceMessage(colors.bgRed.black(' X ') + ` Socket error: ${err}`)
            this.destroy()
        })
        socket.on('close', () => {
            this.emitServiceMessage(this.translate.instant('Connection closed'))
            this.destroy()
        })
        socket.on('data', data => {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
            const byteLength = buf.byteLength
            try {
                this.onData(buf)
            } finally {
                this.deferAck(() => socket.ackData(byteLength))
            }
        })
    }

    getTelnetState (): TelnetProtocolState {
        return {
            telnetProtocol: this.telnetProtocol,
            telnetRemoteEcho: this.telnetRemoteEcho,
            forceEcho: this.streamProcessor.forceEcho,
            nawsEnabled: this.nawsEnabled,
        }
    }

    private applyTelnetState (state?: TelnetProtocolState): void {
        if (state?.telnetProtocol) {
            this.telnetProtocol = true
            this.telnetRemoteEcho = !!state.telnetRemoteEcho
            this.nawsEnabled = !!state.nawsEnabled
            if (this.telnetRemoteEcho) {
                this.remoteOptions.add(TelnetOptions.ECHO)
            }
            if (this.nawsEnabled) {
                this.localOptions.add(TelnetOptions.NEGO_WINDOW_SIZE)
            }
        }
        if (typeof state?.forceEcho === 'boolean') {
            this.streamProcessor.forceEcho = state.forceEcho
            if (state.forceEcho) {
                this.localOptions.add(TelnetOptions.ECHO)
            }
        } else if (state?.telnetRemoteEcho) {
            this.streamProcessor.forceEcho = false
        }
    }

    private scheduleStreamStart (): void {
        if (this.streamStartTimer) {
            clearTimeout(this.streamStartTimer)
        }
        this.streamStartTimer = setTimeout(() => {
            this.streamStartTimer = null
            if (!this.destroying) {
                this.streamProcessor.start()
            }
        })
    }

    /**
     * Synchronously claims an existing main-process telnet connection for a
     * cross-window transfer before the source window detaches.
     */
    attachTransferred (id: string, pendingOutput?: string, state?: TelnetProtocolState): boolean {
        const socket = new TelnetSocketProxy()
        this.bindProxy(socket)
        this.applyTelnetState(state)
        if (pendingOutput) {
            this.restoreInitialDataBuffer(Buffer.from(pendingOutput, 'latin1'))
        }
        if (!socket.tryRestoreSync(id)) {
            return false
        }
        this.socket = socket
        this.open = true
        this.scheduleStreamStart()
        return true
    }

    async start (options?: { restoreFromSocketID?: string|null, pendingOutput?: string, telnetState?: TelnetProtocolState }): Promise<void> {
        const socket = this.socket = new TelnetSocketProxy()
        this.bindProxy(socket)

        if (options?.restoreFromSocketID && await socket.tryRestore(options.restoreFromSocketID)) {
            if (this.destroying) {
                return
            }
            this.applyTelnetState(options.telnetState)
            if (options.pendingOutput) {
                this.restoreInitialDataBuffer(Buffer.from(options.pendingOutput, 'latin1'))
            }
            // Re-attached to the live main-process connection after a
            // cross-window drag — skip handshake messaging and login scripts.
            this.open = true
            this.scheduleStreamStart()
            return
        }

        this.emitServiceMessage(this.translate.instant('Connecting to {host}', { host: this.profile.options.host }))

        try {
            await socket.connect(this.profile.options.port ?? 23, this.profile.options.host)
        } catch (err) {
            this.destroy()
            throw err
        }

        if (this.destroying) {
            return
        }

        this.emitServiceMessage(this.translate.instant('Connected'))
        this.open = true
        this.scheduleStreamStart()
        this.loginScriptProcessor?.executeUnconditionalScripts()
    }

    requestOption (cmd: TelnetCommands, option: TelnetOptions): void {
        if (cmd === TelnetCommands.DO || cmd === TelnetCommands.DONT) {
            this.remotePending.add(option)
        } else if (cmd === TelnetCommands.WILL || cmd === TelnetCommands.WONT) {
            this.localPending.add(option)
        }
        this.emitTelnet(cmd, option)
    }

    emitServiceMessage (msg: string): void {
        this.serviceMessage.next(msg)
        this.logger.info(stripAnsi(msg))
    }

    private pendingInitialIAC = false

    private containsTelnetIACSequence (data: Buffer): boolean {
        for (let i = 0; i < data.length - 1; i++) {
            if (data[i] === TelnetCommands.IAC) {
                const cmd = data[i + 1]
                if (cmd >= TelnetCommands.SUBOPTION_END && cmd <= TelnetCommands.IAC) {
                    return true
                }
            }
        }
        return false
    }

    onData (data: Buffer): void {
        if (!this.telnetProtocol) {
            if (this.pendingInitialIAC) {
                this.pendingInitialIAC = false
                data = Buffer.concat([Buffer.from([TelnetCommands.IAC]), data])
            }
            if (this.containsTelnetIACSequence(data)) {
                this.telnetProtocol = true
                this.requestOption(TelnetCommands.DO, TelnetOptions.SUPPRESS_GO_AHEAD)
                this.requestOption(TelnetCommands.WILL, TelnetOptions.TERMINAL_TYPE)
                this.requestOption(TelnetCommands.WILL, TelnetOptions.NEGO_WINDOW_SIZE)
            } else if (data.length > 0 && data[data.length - 1] === TelnetCommands.IAC) {
                // Hold a lone trailing 0xFF byte across packet boundaries in case
                // the server's initial Telnet handshake split IAC and its command.
                this.pendingInitialIAC = true
                data = data.subarray(0, data.length - 1)
                if (!data.length) {
                    return
                }
            }
        }
        if (this.telnetProtocol) {
            data = this.processTelnetProtocol(data)
        }
        this.emitOutput(data)
    }

    emitTelnet (command: TelnetCommands, option: TelnetOptions): void {
        this.logger.debug('>', TelnetCommands[command], TelnetOptions[option] || option)
        this.socket?.write(Buffer.from([TelnetCommands.IAC, command, option]))
    }

    emitTelnetSuboption (option: TelnetOptions, value: Buffer): void {
        this.logger.debug('>', 'SUBOPTION', TelnetOptions[option], value)
        // RFC 854: any 0xFF byte inside a suboption payload (e.g. NAWS width 255)
        // must be escaped as IAC IAC.
        const escaped: number[] = []
        for (const byte of value) {
            escaped.push(byte)
            if (byte === TelnetCommands.IAC) {
                escaped.push(TelnetCommands.IAC)
            }
        }
        this.socket?.write(Buffer.from([
            TelnetCommands.IAC,
            TelnetCommands.SUBOPTION,
            option,
            ...escaped,
            TelnetCommands.IAC,
            TelnetCommands.SUBOPTION_END,
        ]))
    }

    processTelnetProtocol (data: Buffer): Buffer {
        if (this.telnetRemainder.length) {
            data = Buffer.concat([this.telnetRemainder, data])
            this.telnetRemainder = Buffer.alloc(0)
        }
        const output: Buffer[] = []
        while (data.length) {
            const iacIndex = data.indexOf(TelnetCommands.IAC)
            if (iacIndex < 0) {
                output.push(data)
                break
            }
            if (iacIndex > 0) {
                output.push(data.slice(0, iacIndex))
                data = data.slice(iacIndex)
            }

            if (data.length < 2) {
                // TCP split the IAC from its command byte.
                this.telnetRemainder = data
                break
            }
            const command = data[1]
            const commandName = TelnetCommands[command]
            if (command === TelnetCommands.IAC) {
                // Escaped literal 0xFF byte in payload.
                output.push(Buffer.from([TelnetCommands.IAC]))
                data = data.slice(2)
                continue
            }

            if (command === TelnetCommands.SUBOPTION) {
                if (data.length < 3) {
                    this.telnetRemainder = data
                    break
                }
                const option = data[2]
                const optionName = TelnetOptions[option]
                // Scan past escaped IAC IAC pairs so literal 0xFF 0xF0 inside a
                // suboption payload is not mistaken for IAC SE.
                let endIndex = -1
                for (let i = 3; i < data.length - 1; i++) {
                    if (data[i] === TelnetCommands.IAC) {
                        if (data[i + 1] === TelnetCommands.IAC) {
                            i++
                            continue
                        }
                        if (data[i + 1] === TelnetCommands.SUBOPTION_END) {
                            endIndex = i
                            break
                        }
                    }
                }
                if (endIndex < 0) {
                    if (data.length > MAX_TELNET_REMAINDER) {
                        // Peer never terminated the suboption; drop its header
                        // rather than buffering unboundedly and stalling output.
                        this.logger.warn('Unterminated Telnet suboption exceeded buffer limit; discarding header')
                        data = data.slice(3)
                        continue
                    }
                    // Wait for the rest of the suboption instead of slicing mid-frame.
                    this.telnetRemainder = data
                    break
                }
                const optionValue = data.slice(3, endIndex)
                this.logger.debug('<', commandName || command, optionName || option, optionValue)
                if (option === TelnetOptions.TERMINAL_TYPE && optionValue[0] === TelnetCommands.SUBOPTION_SEND) {
                    this.emitTelnetSuboption(option, Buffer.from([0, ...Buffer.from('XTERM-256COLOR')]))
                }
                data = data.slice(endIndex + 2)
                continue
            }

            const isOptionNegotiation = command === TelnetCommands.WILL ||
                command === TelnetCommands.WONT ||
                command === TelnetCommands.DO ||
                command === TelnetCommands.DONT
            if (!isOptionNegotiation) {
                // RFC 854 two-byte Telnet commands (e.g. GA, NOP, AYT, BRK).
                this.logger.debug('<', commandName || command)
                data = data.slice(2)
                continue
            }

            if (data.length < 3) {
                // Split between the negotiation command and its option byte.
                this.telnetRemainder = data
                break
            }
            const option = data[2]
            const optionName = TelnetOptions[option]
            data = data.slice(3)
            this.logger.debug('<', commandName || command, optionName || option)
            this.handleTelnetNegotiation(command, option)
        }
        return output.length ? Buffer.concat(output) : Buffer.alloc(0)
    }

    private handleTelnetNegotiation (command: TelnetCommands, option: TelnetOptions): void {
        if (command === TelnetCommands.WILL) {
            const wasPending = this.remotePending.delete(option)
            if ([
                TelnetOptions.SUPPRESS_GO_AHEAD,
                TelnetOptions.ECHO,
            ].includes(option)) {
                const alreadyEnabled = this.remoteOptions.has(option)
                this.remoteOptions.add(option)
                if (!wasPending && !alreadyEnabled) {
                    this.emitTelnet(TelnetCommands.DO, option)
                }
                if (option === TelnetOptions.ECHO) {
                    const wasForced = this.streamProcessor.forceEcho
                    this.telnetRemoteEcho = true
                    this.streamProcessor.forceEcho = false
                    if (wasForced || this.localOptions.delete(option)) {
                        this.requestOption(TelnetCommands.WONT, option)
                    }
                }
            } else {
                this.logger.debug('(!) Unhandled option')
                this.remoteOptions.delete(option)
                if (!wasPending) {
                    this.emitTelnet(TelnetCommands.DONT, option)
                }
            }
        } else if (command === TelnetCommands.WONT) {
            const wasPending = this.remotePending.delete(option)
            const wasEnabled = this.remoteOptions.delete(option)
            if (option === TelnetOptions.ECHO) {
                this.telnetRemoteEcho = false
            }
            // RFC 1143: only acknowledge WONT with DONT when disabling an active
            // option (never reply DONT to a peer confirming an already-off option).
            if (wasEnabled && !wasPending) {
                this.emitTelnet(TelnetCommands.DONT, option)
            }
        } else if (command === TelnetCommands.DO) {
            const wasPending = this.localPending.delete(option)
            if (option === TelnetOptions.NEGO_WINDOW_SIZE) {
                const alreadyEnabled = this.localOptions.has(option)
                this.localOptions.add(option)
                this.nawsEnabled = true
                if (!wasPending && !alreadyEnabled) {
                    this.emitTelnet(TelnetCommands.WILL, option)
                }
                if (this.lastWidth && this.lastHeight) {
                    this.emitSize()
                }
            } else if (option === TelnetOptions.ECHO) {
                if (this.telnetRemoteEcho) {
                    this.localOptions.delete(option)
                    this.streamProcessor.forceEcho = false
                    if (!wasPending) {
                        this.emitTelnet(TelnetCommands.WONT, option)
                    }
                } else {
                    const alreadyEnabled = this.localOptions.has(option)
                    this.localOptions.add(option)
                    this.streamProcessor.forceEcho = true
                    if (!wasPending && !alreadyEnabled) {
                        this.emitTelnet(TelnetCommands.WILL, option)
                    }
                }
            } else if (option === TelnetOptions.TERMINAL_TYPE) {
                const alreadyEnabled = this.localOptions.has(option)
                this.localOptions.add(option)
                if (!wasPending && !alreadyEnabled) {
                    this.emitTelnet(TelnetCommands.WILL, option)
                }
            } else {
                this.logger.debug('(!) Unhandled option')
                this.localOptions.delete(option)
                if (!wasPending) {
                    this.emitTelnet(TelnetCommands.WONT, option)
                }
            }
        } else if (command === TelnetCommands.DONT) {
            const wasPending = this.localPending.delete(option)
            const wasEnabled = this.localOptions.delete(option)
            if (option === TelnetOptions.ECHO) {
                this.streamProcessor.forceEcho = false
            } else if (option === TelnetOptions.NEGO_WINDOW_SIZE) {
                this.nawsEnabled = false
            }
            if (wasEnabled && !wasPending) {
                this.emitTelnet(TelnetCommands.WONT, option)
            }
        }
    }

    resize (w: number, h: number): void {
        if (w && h) {
            this.lastWidth = w
            this.lastHeight = h
        }
        if (this.lastWidth && this.lastHeight && this.telnetProtocol && this.nawsEnabled) {
            this.emitSize()
        }
    }

    private emitSize () {
        if (this.lastWidth && this.lastHeight) {
            this.emitTelnetSuboption(TelnetOptions.NEGO_WINDOW_SIZE, Buffer.from([
                this.lastWidth >> 8, this.lastWidth & 0xff,
                this.lastHeight >> 8, this.lastHeight & 0xff,
            ]))
        } else {
            this.emitTelnet(TelnetCommands.WONT, TelnetOptions.NEGO_WINDOW_SIZE)
        }
    }

    getID (): string|null {
        return this.socket?.getID() ?? null
    }

    write (data: Buffer): void {
        if (!this.socket) {
            return
        }
        // RFC 854: escape literal 0xFF at the transport boundary so every
        // upstream producer (including ZMODEM middleware inserted at index 0)
        // is safely escaped without affecting emitTelnet() control frames.
        if (this.telnetProtocol && data.includes(TelnetCommands.IAC)) {
            const escaped: number[] = []
            for (const byte of data) {
                escaped.push(byte)
                if (byte === TelnetCommands.IAC) {
                    escaped.push(TelnetCommands.IAC)
                }
            }
            this.socket.write(Buffer.from(escaped))
            return
        }
        this.socket.write(data)
    }

    override drainOutput (): Promise<void> {
        return this.socket?.drainOutput() ?? Promise.resolve()
    }

    kill (_signal?: string): void {
        this.socket?.destroy()
    }

    override async destroy (): Promise<void> {
        if (this.destroying) {
            return
        }
        this.destroying = true
        if (this.streamStartTimer) {
            clearTimeout(this.streamStartTimer)
            this.streamStartTimer = null
        }
        this.telnetRemainder = Buffer.alloc(0)
        if (this.keepPTYAlive) {
            // Detach without killing the live main-process connection so the
            // target window of a cross-window drag can re-attach it by id.
            this.socket?.detach()
            this.releaseRendererState()
            this.socket = null
            return
        }
        this.streamProcessor.close()
        this.serviceMessage.complete()
        this.kill()
        await super.destroy()
        this.socket?.destroy()
        this.socket = null
    }

    async getChildProcesses (): Promise<any[]> {
        return []
    }

    async gracefullyKillProcess (): Promise<void> {
        this.kill()
    }

    supportsWorkingDirectory (): boolean {
        return false
    }

    async getWorkingDirectory (): Promise<string|null> {
        return null
    }
}
