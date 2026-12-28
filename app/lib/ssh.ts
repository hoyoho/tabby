import * as fs from 'fs'
import * as net from 'net'
import * as crypto from 'crypto'
import { v4 as uuidv4 } from 'uuid'
import { ipcMain, webContents } from 'electron'
import { Application } from './app'
import { SSHAlgorithmType, supportedAlgorithms } from './sshAlgorithms'
import * as russh from 'russh'
import * as shellQuote from 'shell-quote'
import { resolveX11DisplaySpec } from '../../tabby-core/src/x11'
import { DataQueue } from './dataQueue'
import { SFTPSessionRegistry } from './sshSftp'
import { ForwardedPort, ForwardedPortHost, type ForwardedPortConfig } from './sshForwarding'
import { selectNextAuthMethod, updateAuthPlanAfterFailure } from './sshAuthSelection'
export type { ForwardedPortConfig } from './sshForwarding'

/**
 * How long a connection with zero attached renderers survives. Covers the
 * cross-window drag race: the source window detaches before the target window
 * attaches, and a dropped/failed transfer must not leak an open connection.
 */
const GRACE_PERIOD_MS = 10000

/**
 * How many socket chunks may sit in the serialized write queue before the
 * local socket is paused. Bounds memory when a forwarded port is much faster
 * than the SSH channel.
 */
const MAX_QUEUED_SOCKET_WRITES = 16

const WINDOWS_OPENSSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

// Minimal ANSI helpers — the service messages keep the same look as the old
// renderer-side ansi-colors output without pulling the dependency in.
/* eslint-disable no-useless-concat */
const ansi = (codes: number[], text: string): string => `\x1b[${codes.join(';')}m${text}\x1b[0m`
const MSG_X = ansi([41, 30], ' X ')
const MSG_WARN = ansi([43, 33], ' ! ')
const MSG_PROXY_COMMAND = ansi([44, 30], ' Proxy command ')
const MSG_PROXY = ansi([44, 30], ' Proxy ')
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '')

/**
 * Serializes async writes onto one promise chain. russh's `channel.write()`
 * does not guarantee FIFO order for concurrent calls, so a second native write
 * must not start before the previous one settles. `onError` is expected not to
 * throw: the returned promise always resolves, keeping the queue usable after
 * a failed or closed channel.
 */
function enqueueWrite (queue: Promise<void>, write: () => Promise<void>, onError: (err: unknown) => void): Promise<void> {
    return queue.then(write).catch(err => {
        onError(err)
    })
}

/** A service message that still needs renderer-side translation. */
export interface TranslatableMessage {
    t: string
    p?: Record<string, unknown>
}

/** Subset of `config.store.ssh` the main process needs. Secrets stay out. */
export interface SSHConfigSnapshot {
    agentType: string
    agentPath?: string
    x11Display?: string
}

/** Profile options minus secrets (`password` is stripped renderer-side). */
export interface SSHConnectionOptions {
    host: string
    port?: number
    user: string
    auth: null|'password'|'publicKey'|'agent'|'keyboardInteractive'
    privateKeys: string[]
    keepaliveInterval: number
    keepaliveCountMax: number
    readyTimeout: number | null
    x11: boolean
    skipBanner: boolean
    agentForward: boolean
    algorithms: Record<SSHAlgorithmType, string[]>
    proxyCommand: string | null
    forwardedPorts: ForwardedPortConfig[]
    socksProxyHost: string | null
    socksProxyPort: number | null
    httpProxyHost: string | null
    httpProxyPort: number | null
}

export interface PromptPayload {
    msgid: string
    params?: Record<string, unknown>
    password: boolean
    showRememberCheckbox?: boolean
    value?: string|null
}

type AuthMethod = {
    type: 'none'|'prompt-password'
} | {
    type: 'keyboard-interactive',
    savedPassword?: string
} | {
    type: 'saved-password',
    password: string
} | {
    type: 'publickey'
    name: string
    contents: Buffer
} | ({
    type: 'agent',
    publicKey?: russh.SshPublicKey
} & ({
    kind: 'unix-socket',
    path: string
} | {
    kind: 'named-pipe',
    path: string
} | {
    kind: 'pageant',
}))

function sshAuthTypeForMethod (m: AuthMethod): string {
    switch (m.type) {
        case 'none': return 'none'
        case 'prompt-password': return 'password'
        case 'saved-password': return 'password'
        case 'keyboard-interactive': return 'keyboard-interactive'
        case 'publickey': return 'publickey'
        case 'agent': return 'publickey'
    }
}

interface PendingCallback {
    method: string
    args: any[]
    resolve: (value: any) => void
    reject: (reason: any) => void
}

interface ChannelEntry {
    channel: russh.Channel
    queue: DataQueue
    /**
     * Serializes native writes: russh's async `channel.write()` does not
     * guarantee FIFO order for concurrent calls, which corrupts large ZMODEM
     * uploads (chunks arrive out of order). Only one write may be in flight at
     * a time.
     */
    writeQueue: Promise<void>
    /** False until the renderer has wired its `ssh:<conn>:ch:<ch>:*` listeners. */
    /** Renderers that have finished `wire()` and sent `ssh:ch-ready`. */
    readyOwners: Set<number>
    eofReceived: boolean
    closedReceived: boolean
    /** Ref-counted stack of renderer webContentsIds holding this channel (top = active owner). */
    owners: number[]
    graceTimer?: ReturnType<typeof setTimeout>
}

/**
 * Main-process host for one live SSH connection. Everything the old
 * renderer-side SSHSession did with russh happens here now; all renderer
 * services (modals, password storage, known hosts, file providers) are
 * reached through the `ssh:cb` callback bridge targeting the owner window.
 */
class SSHConnection {
    closed = false
    open = false
    attachers = new Set<number>()
    private attacherCounts = new Map<number, number>()
    dependents = new Set<string>()
    owner: number|null = null
    client: russh.SSHClient|russh.AuthenticatedSSHClient|null = null
    /** Truthy snapshot for launchWinSCP (russh KeyPair cannot cross IPC). */
    activePrivateKey = false
    authUsername: string|null = null

    private channels = new Map<string, ChannelEntry>()
    private activeAgents = new Set<russh.SSHAgentStream>()
    private sftp = new SFTPSessionRegistry(id => this.emit('sftp-closed', id))
    private pendingCallbacks = new Map<string, PendingCallback>()
    private forwardedPorts: ForwardedPort[] = []
    private savedPassword?: string
    private x11ForwardingEnabled = false
    private graceTimer: ReturnType<typeof setTimeout>|null = null
    private destroying = false
    /** Set when the user dismissed an auth prompt — the connect failure is a cancellation, not a rejection. */
    private userCancelledAuthentication = false
    /**
     * Set when the server rejected the stored credential via direct password
     * auth. The credential is deliberately kept: a rejection (lockout, IP
     * restriction, changed password) says nothing about whether the user still
     * wants it stored. It is only used to avoid prefilling a known-bad secret
     * into the retry prompt.
     */
    private storedPasswordRejected = false

    constructor (
        private id: string,
        private app: Application,
        private manager: SSHConnectionManager,
        private options: SSHConnectionOptions,
        private config: SSHConfigSnapshot,
        private jumpConnectionId: string|null,
    ) {
        if (jumpConnectionId) {
            this.manager.getConnection(jumpConnectionId)?.dependents.add(id)
        }
    }

    addAttacher (webContentsId: number): void {
        const next = (this.attacherCounts.get(webContentsId) ?? 0) + 1
        this.attacherCounts.set(webContentsId, next)
        this.attachers.add(webContentsId)
    }

    /** Decrements one proxy's claim for `webContentsId`; returns true when that window holds no more claims. */
    removeAttacher (webContentsId: number): boolean {
        const count = this.attacherCounts.get(webContentsId) ?? 0
        if (count <= 1) {
            this.attacherCounts.delete(webContentsId)
            return this.attachers.delete(webContentsId)
        }
        this.attacherCounts.set(webContentsId, count - 1)
        return false
    }

    /** Removes every claim held by a closed/reloaded window. */
    dropAttacher (webContentsId: number): boolean {
        this.attacherCounts.delete(webContentsId)
        return this.attachers.delete(webContentsId)
    }

    private emit (event: string, ...args: any[]): void {
        this.app.sendToWebContents(this.attachers, `ssh:${this.id}:${event}`, ...args)
    }

    private isChannelOwnerReady (entry: ChannelEntry): boolean {
        const ownerId = this.activeChannelOwner(entry)
        return ownerId !== undefined && entry.readyOwners.has(ownerId)
    }

    private activeChannelOwner (entry: ChannelEntry): number|undefined {
        for (let i = entry.owners.length - 1; i >= 0; i--) {
            const id = entry.owners[i]
            if (this.attachers.has(id)) {
                return id
            }
        }
        return undefined
    }

    /** Routes a shell channel event strictly to its active owning window, never broadcasting to other windows on a shared connection. */
    private emitChannel (chId: string, event: string, ...args: any[]): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            return
        }
        const ownerId = this.activeChannelOwner(entry)
        if (ownerId === undefined) {
            return
        }
        this.app.sendToWebContents([ownerId], `ssh:${this.id}:ch:${chId}:${event}`, ...args)
    }

    /** One-way user-facing notification; the owning renderer turns it into a toast. */
    private notify (level: 'info'|'notice'|'error', message: string, details?: string): void {
        this.emit('notification', { level, message, details })
    }

    // ── UI callback bridge ────────────────────────────────────────────────

    private request (method: string, ...args: any[]): Promise<any> {
        if (this.closed) {
            return Promise.reject(new Error('SSH connection closed'))
        }
        return new Promise((resolve, reject) => {
            const cbId = uuidv4()
            const pending: PendingCallback = { method, args, resolve, reject }
            this.pendingCallbacks.set(cbId, pending)
            this.deliverCallback(cbId, pending)
        })
    }

    private deliverCallback (cbId: string, pending: PendingCallback): void {
        if (this.closed) {
            this.pendingCallbacks.delete(cbId)
            pending.reject(new Error('SSH connection closed'))
            return
        }
        if (this.owner == null) {
            return
        }
        const wc = webContents.fromId(this.owner)
        if (!wc || wc.isDestroyed()) {
            // The owner disappeared between the ownership handoff and delivery:
            // fail the request instead of leaving the caller waiting forever.
            this.pendingCallbacks.delete(cbId)
            pending.reject(new Error('SSH owner window is gone'))
            return
        }
        wc.send('ssh:cb', this.id, cbId, pending.method, ...pending.args)
    }

    /**
     * Move UI callbacks to a new owner. When `owner` becomes `null` before
     * authentication completes (`!this.open`), reject pending callbacks
     * immediately because `ssh:attach` refuses unauthenticated connections.
     */
    handoffOwner (owner: number|null): void {
        if (this.owner === owner) {
            return
        }
        this.owner = owner
        if (owner != null) {
            this.resendPendingCallbacks()
        } else if (!this.open) {
            this.rejectPendingCallbacks('SSH owner window closed')
        }
    }

    handleCallbackResponse (cbId: string, payload: { ok: boolean, result?: any, error?: string }): void {
        const pending = this.pendingCallbacks.get(cbId)
        if (!pending) {
            return
        }
        this.pendingCallbacks.delete(cbId)
        if (payload.ok) {
            pending.resolve(payload.result)
        } else {
            pending.reject(new Error(payload.error ?? 'Callback failed'))
        }
    }

    /** After a cross-window attach the new owner must see pending prompts. */
    resendPendingCallbacks (): void {
        for (const [cbId, pending] of this.pendingCallbacks) {
            this.deliverCallback(cbId, pending)
        }
    }

    private rejectPendingCallbacks (reason: string): void {
        for (const pending of this.pendingCallbacks.values()) {
            pending.reject(new Error(reason))
        }
        this.pendingCallbacks.clear()
    }

    private emitServiceMessage (msg: string|TranslatableMessage): void {
        this.emit('service-message', msg)
        if (typeof msg === 'string') {
            console.info(`[ssh] ${stripAnsi(msg)}`)
        }
    }

    // ── connection lifecycle ──────────────────────────────────────────────

    async connect (): Promise<void> {
        try {
            await this.connectInner()
            if (this.closed) {
                this.cleanupResources()
                return
            }
            this.open = true
            this.emit('opened')
        } catch (err) {
            if (this.closed) {
                this.cleanupResources()
                return
            }
            const message = err instanceof Error ? err.message : String(err)
            this.emit('connect-failed', message)
            setImmediate(() => this.destroy())
        }
    }

    // eslint-disable-next-line max-statements
    private async connectInner (): Promise<void> {
        const options = this.options
        const allAuthMethods = await this.initAuthMethods()
        if (this.closed) {
            throw new Error('SSH connection closed')
        }

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!options.algorithms) {
            throw new Error('No algorithms configured')
        }

        // eslint-disable-next-line @typescript-eslint/init-declarations
        let transport: russh.SshTransport
        if (options.proxyCommand) {
            this.emitServiceMessage(`${MSG_PROXY_COMMAND} Using ${options.proxyCommand}`)
            const parsedTokens = shellQuote.parse(options.proxyCommand)
            if (parsedTokens.some(item => typeof item === 'object' && 'op' in item)) {
                throw new Error('Shell operators are not supported in ProxyCommand')
            }
            const argv = parsedTokens.filter((item): item is string => typeof item === 'string')
            if (!argv.length) {
                throw new Error('Empty proxy command')
            }
            transport = await russh.SshTransport.newCommand(argv[0], argv.slice(1))
        } else if (this.jumpConnectionId) {
            const jump = this.manager.getConnection(this.jumpConnectionId)
            if (!jump || !(jump.client instanceof russh.AuthenticatedSSHClient)) {
                throw new Error('Jump connection is not authenticated')
            }
            const channel = await jump.client.openTCPForwardChannel({
                addressToConnectTo: options.host,
                portToConnectTo: options.port ?? 22,
                originatorAddress: '127.0.0.1',
                originatorPort: 0,
            })
            transport = await russh.SshTransport.newSshChannel(channel.take())
        } else if (options.socksProxyHost) {
            this.emitServiceMessage(`${MSG_PROXY} Using ${options.socksProxyHost}:${options.socksProxyPort}`)
            transport = await russh.SshTransport.newSocksProxy(
                options.socksProxyHost,
                options.socksProxyPort ?? 1080,
                options.host,
                options.port ?? 22,
            )
        } else if (options.httpProxyHost) {
            this.emitServiceMessage(`${MSG_PROXY} Using ${options.httpProxyHost}:${options.httpProxyPort}`)
            transport = await russh.SshTransport.newHttpProxy(
                options.httpProxyHost,
                options.httpProxyPort ?? 8080,
                options.host,
                options.port ?? 22,
            )
        } else {
            const host = options.host.trim()
            const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
            transport = await russh.SshTransport.newSocket(`${formattedHost}:${options.port ?? 22}`)
        }
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.closed) {
            throw new Error('SSH connection closed')
        }

        this.client = await russh.SSHClient.connect(
            transport,
            async key => this.verifyHostKey(key),
            {
                preferred: {
                    ciphers: options.algorithms[SSHAlgorithmType.CIPHER].filter(x => supportedAlgorithms[SSHAlgorithmType.CIPHER].includes(x)),
                    kex: options.algorithms[SSHAlgorithmType.KEX].filter(x => supportedAlgorithms[SSHAlgorithmType.KEX].includes(x)),
                    mac: options.algorithms[SSHAlgorithmType.HMAC].filter(x => supportedAlgorithms[SSHAlgorithmType.HMAC].includes(x)),
                    key: options.algorithms[SSHAlgorithmType.HOSTKEY].filter(x => supportedAlgorithms[SSHAlgorithmType.HOSTKEY].includes(x)),
                    compression: options.algorithms[SSHAlgorithmType.COMPRESSION].filter(x => supportedAlgorithms[SSHAlgorithmType.COMPRESSION].includes(x)),
                },
                keepaliveIntervalSeconds: options.keepaliveInterval ? Math.round(options.keepaliveInterval / 1000) : undefined,
                keepaliveCountMax: options.keepaliveCountMax,
                connectionTimeoutSeconds: options.readyTimeout ? Math.round(options.readyTimeout / 1000) : undefined,
            },
        )

        this.client.banner$.subscribe(banner => {
            if (!options.skipBanner) {
                this.emitServiceMessage(banner)
            }
        })

        let previouslyDisconnected = false
        this.client.disconnect$.subscribe(() => {
            if (!previouslyDisconnected) {
                previouslyDisconnected = true
                // Let service messages drain
                setTimeout(() => this.destroy())
            }
        })

        // Username

        this.authUsername ??= options.user
        if (!this.authUsername) {
            const result = await this.request('prompt', {
                msgid: 'Username for {host}',
                params: { host: options.host },
                password: false,
            } as PromptPayload)
            this.authUsername = result?.value ?? null
        }

        if (this.authUsername?.startsWith('$')) {
            try {
                this.authUsername = process.env[this.authUsername.slice(1)] ?? this.authUsername
            } catch {
                this.authUsername = 'root'
            }
        }

        // Stored password for the resolved username

        if (this.authUsername) {
            const storedPassword = await this.request('load-password', { username: this.authUsername })
            if (storedPassword != null) {
                this.populateStoredPassword(allAuthMethods, storedPassword)
            }
        }

        const authenticatedClient = await this.handleAuth(allAuthMethods)
        if (authenticatedClient) {
            this.client = authenticatedClient
        } else {
            try {
                void Promise.resolve(this.client.disconnect()).catch(() => undefined)
            } catch { /* ignore */ }
            // Saved credentials are never discarded on failure: the server may
            // reject a valid password (lockout, IP restriction, PAM policy),
            // and the user's stored secret is theirs to keep. A new password is
            // written only when the user asks to remember it and it actually
            // authenticates.
            throw new Error(this.userCancelledAuthentication ? 'Authentication cancelled' : 'Authentication rejected')
        }

        // Auth success

        if (this.savedPassword != null) {
            const passwordToSave = this.savedPassword
            this.savedPassword = undefined
            await this.request('save-password', { password: passwordToSave, username: this.authUsername })
        }

        for (const fw of options.forwardedPorts) {
            const forward = new ForwardedPortHost(fw)
            await this.addPortForward(forward).catch(e => {
                this.notify('error', `Failed to forward port ${forward}`, String(e))
            })
        }

        this.setupChannelPumps()
    }

    private populateStoredPassword (methods: AuthMethod[], storedPassword: string): void {
        const auth = this.options.auth
        if (!auth || auth === 'password') {
            const hasSavedPassword = methods.some(m => m.type === 'saved-password' && m.password === storedPassword)
            if (!hasSavedPassword) {
                const promptIndex = methods.findIndex(m => m.type === 'prompt-password')
                const insertIndex = promptIndex >= 0 ? promptIndex : methods.length
                methods.splice(insertIndex, 0, { type: 'saved-password', password: storedPassword })
            }
        }
        // Keyboard-interactive deliberately never touches the stored
        // credential: every KI round must be typed in fresh.
    }

    // eslint-disable-next-line max-statements
    private async initAuthMethods (): Promise<AuthMethod[]> {
        const methods: AuthMethod[] = [{ type: 'none' }]
        const options = this.options
        if (!options.auth || options.auth === 'publicKey') {
            if (options.privateKeys.length) {
                for (let pk of options.privateKeys) {
                    pk = pk.replace('%h', options.host)
                    pk = pk.replace('%r', options.user)
                    const contents = await this.request('retrieve-file', { path: pk })
                    if (!contents) {
                        this.emitServiceMessage(`${MSG_WARN} Could not load private key ${pk}`)
                        continue
                    }
                    const buffer = Buffer.from(contents)

                    // If the file parses as a public key, it was likely a .pub
                    // file mistakenly configured in the privateKeys list.
                    try {
                        russh.parsePublicKey(buffer.toString('utf-8'))
                        this.emitServiceMessage(
                            `${MSG_WARN} Expected a private key, but ${pk} appears to be a public key. Skipping it for private key authentication.`,
                        )
                        continue
                    } catch {
                        // Not a valid public key; treat the contents as a private key below.
                    }

                    methods.push({ type: 'publickey', name: pk, contents: buffer })
                }
            } else {
                // Auto key discovery stays renderer-side (plugin importers).
                const keys: { name: string, contents: ArrayLike<number> }[] = await this.request('locate-private-keys')
                for (const key of keys) {
                    methods.push({ type: 'publickey', name: key.name, contents: Buffer.from(key.contents) })
                }
            }
        }

        if (!options.auth || options.auth === 'agent') {
            const spec = await this.getAgentConnectionSpec()
            if (spec) {
                if (options.privateKeys.length) {
                    for (let pk of options.privateKeys) {
                        pk = pk.replace('%h', options.host)
                        pk = pk.replace('%r', options.user)
                        const pubKeyPath = pk.endsWith('.pub') ? pk : pk + '.pub'
                        const pubKeyContent = await this.request('retrieve-file', { path: pubKeyPath })
                        if (pubKeyContent) {
                            // eslint-disable-next-line max-depth
                            try {
                                const publicKey = russh.parsePublicKey(Buffer.from(pubKeyContent).toString('utf-8'))
                                methods.push({ type: 'agent', ...spec, publicKey } as AuthMethod)
                                this.emitServiceMessage(`Loaded public key for agent auth: ${pubKeyPath}`)
                            } catch {
                                this.emitServiceMessage(`Could not load public key for agent auth from ${pubKeyPath}`)
                            }
                        } else {
                            this.emitServiceMessage(`Could not load public key for agent auth from ${pubKeyPath}`)
                        }
                    }
                }
                methods.push({ type: 'agent', ...spec })
            }
        }
        if (!options.auth || options.auth === 'password') {
            // `password` was stripped from the profile before spawn — the saved
            // profile password arrives via load-password above instead.
        }
        if (!options.auth || options.auth === 'keyboardInteractive') {
            methods.push({ type: 'keyboard-interactive' })
        }
        // One shared prompt fallback for both password and keyboard-
        // interactive modes (auth = null admits both — push it only once).
        if (!options.auth || options.auth === 'keyboardInteractive' || options.auth === 'password') {
            methods.push({ type: 'prompt-password' })
        }
        return methods
    }

    // eslint-disable-next-line max-statements
    private async getAgentConnectionSpec (): Promise<russh.AgentConnectionSpec|null> {
        if (process.platform === 'win32') {
            const agentType = this.config.agentType
            if (agentType === 'auto') {
                let pipeExists = false
                try {
                    await fs.promises.stat(WINDOWS_OPENSSH_AGENT_PIPE)
                    pipeExists = true
                } catch (e: any) {
                    if (e?.code === 'EBUSY') {
                        pipeExists = true
                    }
                }

                if (pipeExists) {
                    return { kind: 'named-pipe', path: WINDOWS_OPENSSH_AGENT_PIPE }
                } else if (russh.isPageantRunning()) {
                    return { kind: 'pageant' }
                } else {
                    this.emitServiceMessage(`${MSG_WARN} Agent auth selected, but no running Agent process is found`)
                }
            } else if (agentType === 'pageant') {
                return { kind: 'pageant' }
            } else {
                // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
                return { kind: 'named-pipe', path: this.config.agentPath || WINDOWS_OPENSSH_AGENT_PIPE }
            }
        } else {
            const configuredPath = (this.config.agentPath ?? '').trim()
            const envPath = (process.env.SSH_AUTH_SOCK ?? '').trim()
            const agentSocketPath = configuredPath || envPath

            if (!agentSocketPath) {
                this.emitServiceMessage(`${MSG_WARN} Agent auth selected, but SSH_AUTH_SOCK is not set`)
                return null
            }

            // Skip filesystem checks for abstract namespace sockets.
            if (!agentSocketPath.startsWith('@')) {
                try {
                    const stat = await fs.promises.stat(agentSocketPath)
                    if (!stat.isSocket()) {
                        this.emitServiceMessage(`${MSG_WARN} Agent socket path is not a Unix socket: ${agentSocketPath}`)
                        return null
                    }
                } catch (e) {
                    this.emitServiceMessage(`${MSG_WARN} Could not access agent socket ${agentSocketPath}: ${e}`)
                    return null
                }
            }

            return { kind: 'unix-socket', path: agentSocketPath }
        }
        return null
    }

    private async verifyHostKey (key: russh.SshPublicKey): Promise<boolean> {
        this.emitServiceMessage('Host key fingerprint:')
        this.emitServiceMessage(ansi([47, 37], ` ${key.algorithm()} `) + ansi([100], ` ${key.fingerprint()} `))
        const digest = crypto.createHash('sha256').update(key.bytes()).digest('base64')
        return this.request('host-key', {
            selector: {
                host: this.options.host,
                port: this.options.port ?? 22,
                type: key.algorithm(),
            },
            digest,
        })
    }

    private async handleAuth (allAuthMethods: AuthMethod[]): Promise<russh.AuthenticatedSSHClient|null> {
        const client = this.client
        if (!(client instanceof russh.SSHClient)) {
            throw new Error('Wrong state for auth handling')
        }
        if (!this.authUsername) {
            throw new Error('No username')
        }

        const disconnectSub = client.disconnect$.subscribe(() => {
            // Auto auth and >=3 keys found
            if (!this.options.auth && allAuthMethods.filter(x => x.type === 'publickey').length >= 3) {
                this.emitServiceMessage('The server has disconnected during authentication.')
                this.emitServiceMessage('This may happen if too many private key authentication attemps are made.')
                this.emitServiceMessage('You can set the specific private key for authentication in the profile settings.')
            }
        })

        try {
            return await this.handleAuthInner(client, allAuthMethods)
        } finally {
            disconnectSub.unsubscribe()
        }
    }

    // eslint-disable-next-line max-statements
    private async handleAuthInner (client: russh.SSHClient, allAuthMethods: AuthMethod[]): Promise<russh.AuthenticatedSSHClient|null> {
        const noneResult = await client.authenticateNone(this.authUsername!)
        if (noneResult instanceof russh.AuthenticatedSSHClient) {
            return noneResult
        }

        let remainingMethods = [...allAuthMethods]
        let methodsLeft = noneResult.remainingMethods
        // Whether the keyboard-interactive exchange actually ran: the plain
        // password fallback is only for servers that never offered k-i.
        let kiAttempted = false

        const updateAuthPlan = (failure: russh.AuthFailure) => {
            const plan = updateAuthPlanAfterFailure(
                remainingMethods,
                failure,
                sshAuthTypeForMethod,
                (authType): AuthMethod|null => authType === 'keyboard-interactive' ? { type: 'keyboard-interactive' } : null,
            )
            remainingMethods = plan.remainingMethods
            if (plan.allowedMethods.length) {
                methodsLeft = plan.allowedMethods
            }
        }

        while (true) {
            // A user cancellation is terminal — never fall through to the
            // remaining methods (e.g. the prompt fallback) after an ESC.
            if (this.userCancelledAuthentication || this.closed) {
                return null
            }
            const method = selectNextAuthMethod(remainingMethods, methodsLeft, sshAuthTypeForMethod)

            if (!method) {
                return null
            }

            remainingMethods = remainingMethods.filter(x => x !== method)

            if (method.type === 'saved-password') {
                this.emitServiceMessage({ t: 'Using saved password' })
                const result = await client.authenticateWithPassword(this.authUsername, method.password)
                if (result instanceof russh.AuthenticatedSSHClient) {
                    return result
                }
                // Direct password auth with the stored credential. Remember the
                // rejection so the retry prompt does not prefill a password the
                // server just refused, but keep the stored secret itself.
                this.storedPasswordRejected = true
                updateAuthPlan(result)
            }
            if (method.type === 'prompt-password') {
                if (this.options.auth === 'keyboardInteractive' && kiAttempted) {
                    // Explicit KI mode: the server offered k-i and the user
                    // already went through it — don't bounce them into the
                    // plain-password fallback afterwards.
                    continue
                }
                // Never prefill a password the server just rejected: pressing
                // Enter would only burn another auth attempt. The stored
                // secret itself is kept.
                const prefilledPassword = this.storedPasswordRejected
                    ? null
                    : await this.request('load-password', { username: this.authUsername })
                const promptResult = await this.request('prompt', {
                    msgid: 'Password for {user}@{host}',
                    params: {
                        user: this.authUsername,
                        host: this.options.host,
                    },
                    password: true,
                    // In keyboard-interactive mode this prompt is only a
                    // fallback when the server doesn't offer k-i; don't offer
                    // to remember the password there, and never pre-fill it —
                    // KI always starts from a blank input.
                    showRememberCheckbox: this.options.auth !== 'keyboardInteractive',
                    value: this.options.auth === 'keyboardInteractive' ? null : prefilledPassword,
                } as PromptPayload)
                if (promptResult) {
                    const result = await client.authenticateWithPassword(this.authUsername, promptResult.value)
                    if (result instanceof russh.AuthenticatedSSHClient) {
                        // Persist only a password that actually worked. Setting
                        // this before the attempt would store a rejected one if
                        // a later method (e.g. chained keyboard-interactive)
                        // ends up authenticating the connection.
                        if (promptResult.remember) {
                            this.savedPassword = promptResult.value
                        }
                        return result
                    }
                    updateAuthPlan(result)
                } else {
                    // The modal was dismissed (ESC / backdrop) — that is a
                    // cancellation, not a server rejection.
                    this.userCancelledAuthentication = true
                    continue
                }
            }
            if (method.type === 'publickey') {
                try {
                    const key = await this.loadPrivateKey(method.name, method.contents)
                    this.emitServiceMessage(`Trying private key: ${method.name}`)
                    const result = await client.authenticateWithKeyPair(this.authUsername, key, null)
                    if (result instanceof russh.AuthenticatedSSHClient) {
                        this.activePrivateKey = true
                        return result
                    }
                    updateAuthPlan(result)
                } catch (e) {
                    this.emitServiceMessage(`${MSG_WARN} Failed to load private key ${method.name}: ${e}`)
                    continue
                }
            }
            if (method.type === 'keyboard-interactive') {
                kiAttempted = true
                let state: russh.AuthenticatedSSHClient|russh.KeyboardInteractiveAuthenticationState =
                    await client.startKeyboardInteractiveAuthentication(this.authUsername)
                let kiRounds = 0

                while (true) {
                    if (state.state === 'failure') {
                        updateAuthPlan(state)
                        break
                    }

                    const prompts = state.prompts()

                    let responses: string[] = []
                    // OpenSSH can send a k-i request without prompts
                    // just respond ok to it
                    if (prompts.length > 0) {
                        // The user gets 3 in-place attempts; wrong answers make
                        // the server re-prompt, ESC cancels the whole exchange.
                        kiRounds++
                        if (kiRounds > 3) {
                            this.emitServiceMessage('Too many keyboard-interactive attempts')
                            break
                        }
                        // Keyboard-interactive never reuses cached credentials:
                        // every answer is typed in fresh by the user.
                        const prefill: (string|null)[] = prompts.map(() => null)

                        try {
                            responses = await this.request('keyboard-interactive', {
                                name: state.name,
                                instruction: state.instructions,
                                prompts: prompts.map(p => ({ prompt: p.prompt, echo: p.echo })),
                                prefill,
                            })
                        } catch (e) {
                            // eslint-disable-next-line max-depth
                            if (e instanceof Error && e.message === 'Keyboard-interactive auth rejected') {
                                this.userCancelledAuthentication = true
                            }
                            break // this loop
                        }
                    }

                    state = await client.continueKeyboardInteractiveAuthentication(responses)

                    if (state instanceof russh.AuthenticatedSSHClient) {
                        return state
                    }
                }
            }
            if (method.type === 'agent') {
                try {
                    const result = method.publicKey
                        ? await client.authenticateWithAgentIdentity(this.authUsername, method, method.publicKey)
                        : await client.authenticateWithAgent(this.authUsername, method)
                    if (result instanceof russh.AuthenticatedSSHClient) {
                        return result
                    }
                    updateAuthPlan(result)
                } catch (e) {
                    const identitySuffix = method.publicKey ? ` with identity ${method.publicKey.fingerprint()}` : ''
                    this.emitServiceMessage(`${MSG_WARN} Failed to authenticate using agent${identitySuffix}: ${e}`)
                    continue
                }
            }
        }
        return null
    }

    private async loadPrivateKey (_name: string, privateKeyContents: Buffer): Promise<russh.KeyPair> {
        return this.loadPrivateKeyWithPassphraseMaybe(privateKeyContents.toString())
    }

    // eslint-disable-next-line max-statements
    private async loadPrivateKeyWithPassphraseMaybe (privateKey: string): Promise<russh.KeyPair> {
        const keyHash = crypto.createHash('sha512').update(privateKey).digest('hex')

        privateKey = privateKey.replace(/EC PRIVATE KEY/g, 'PRIVATE KEY')

        let triedSavedPassphrase = false
        let passphrase: string|null = null
        while (true) {
            try {
                return await russh.KeyPair.parse(privateKey, passphrase ?? undefined)
            } catch (e) {
                if (!triedSavedPassphrase) {
                    passphrase = await this.request('load-key-passphrase', { keyHash })
                    triedSavedPassphrase = true
                    continue
                }
                if ([
                    'Error: Keys(KeyIsEncrypted)',
                    'Error: Keys(SshKey(Ppk(Encrypted)))',
                    'Error: Keys(SshKey(Ppk(IncorrectMac)))',
                    'Error: Keys(SshKey(Crypto))',
                ].includes(e.toString())) {
                    await this.request('delete-key-passphrase', { keyHash })

                    const result = await this.request('prompt', {
                        msgid: 'Private key passphrase',
                        password: true,
                        showRememberCheckbox: true,
                    } as PromptPayload)
                    if (!result) {
                        throw new Error('Passphrase prompt cancelled')
                    }

                    passphrase = result?.value
                    if (passphrase && result.remember) {
                        await this.request('save-key-passphrase', { keyHash, passphrase })
                    }
                } else {
                    await this.request('notify-error', {
                        msgid: 'Could not read the private key',
                        detail: e.toString(),
                    })
                    throw e
                }
            }
        }
    }

    // ── forwarded ports ───────────────────────────────────────────────────

    // eslint-disable-next-line max-statements
    async addPortForward (fw: ForwardedPort): Promise<void> {
        const client = this.client
        if (!(client instanceof russh.AuthenticatedSSHClient)) {
            throw new Error('Cannot add port forward before auth')
        }
        if (fw.type === 'Local' || fw.type === 'Dynamic') {
            await fw.startLocalListener(async (accept, reject, sourceAddress, sourcePort, targetAddress, targetPort) => {
                if (this.closed || !(this.client instanceof russh.AuthenticatedSSHClient)) {
                    reject()
                    return
                }
                let channel: russh.Channel|null = null
                try {
                    const rawChannel = await this.client.openTCPForwardChannel({
                        addressToConnectTo: targetAddress,
                        portToConnectTo: targetPort,
                        originatorAddress: sourceAddress ?? '127.0.0.1',
                        originatorPort: sourcePort ?? 0,
                    })
                    channel = await this.client.activateChannel(rawChannel)
                    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                    if (this.closed) {
                        void Promise.resolve(channel.close()).catch(() => undefined)
                        reject()
                        return
                    }
                    const socket = accept() as net.Socket|undefined
                    if (!socket || socket.destroyed) {
                        void Promise.resolve(channel.close()).catch(() => undefined)
                        return
                    }
                    this.setupSocketChannelEvents(channel, socket)
                } catch (err) {
                    if (channel) {
                        void Promise.resolve(channel.close()).catch(() => undefined)
                    }
                    console.warn(`[ssh] Remote has rejected the forwarded connection to ${targetAddress}:${targetPort} via ${fw}: ${err}`)
                    reject()
                }
            }).then(() => {
                if (this.closed) {
                    fw.stopLocalListener()
                    return
                }
                this.forwardedPorts.push(fw)
            }).catch(e => {
                console.warn(`[ssh] Failed to forward port ${fw}: ${e}`)
                throw e
            })
        }
        if (fw.type === 'Remote') {
            try {
                await client.forwardTCPPort(fw.host, fw.port)
            } catch (err) {
                console.warn(`[ssh] Remote rejected port forwarding for ${fw}: ${err}`)
                throw err
            }
            if (this.closed) {
                void client.stopForwardingTCPPort(fw.host, fw.port).catch(() => undefined)
                return
            }
            this.forwardedPorts.push(fw)
        }
    }

    async removePortForward (fw: ForwardedPortConfig): Promise<void> {
        const client = this.client
        if (!(client instanceof russh.AuthenticatedSSHClient)) {
            throw new Error('Cannot remove port forward before auth')
        }
        const existing = this.forwardedPorts.find(x =>
            x.type === fw.type &&
            x.host === fw.host &&
            x.port === fw.port &&
            x.targetAddress === fw.targetAddress &&
            x.targetPort === fw.targetPort,
        )
        if (!existing) {
            return
        }
        if (existing.type === 'Local' || existing.type === 'Dynamic') {
            existing.stopLocalListener()
            this.forwardedPorts = this.forwardedPorts.filter(x => x !== existing)
        }
        if (existing.type === 'Remote') {
            await client.stopForwardingTCPPort(existing.host, existing.port)
            this.forwardedPorts = this.forwardedPorts.filter(x => x !== existing)
        }
        console.info(`[ssh] Stopped forwarding ${existing}`)
    }

    listForwardedPorts (): ForwardedPortConfig[] {
        return this.forwardedPorts.map(fw => ({
            type: fw.type,
            host: fw.host,
            port: fw.port,
            targetAddress: fw.targetAddress,
            targetPort: fw.targetPort,
            description: fw.description,
        }))
    }

    // ── incoming channel pumps ────────────────────────────────────────────

    private setupChannelPumps (): void {
        const client = this.client
        if (!(client instanceof russh.AuthenticatedSSHClient)) {
            return
        }

        client.tcpChannelOpen$.subscribe(async event => {
            try {
                if (!(this.client instanceof russh.AuthenticatedSSHClient)) {
                    return
                }

                const channel = await this.client.activateChannel(event.channel)

                const forward = this.forwardedPorts.find(x =>
                    x.type === 'Remote' &&
                    x.port === event.targetPort &&
                    x.host === event.targetAddress,
                )
                if (!forward) {
                    console.warn(`[ssh] Rejected incoming forwarded connection for unrecognized port ${event.targetAddress}:${event.targetPort}`)
                    void Promise.resolve(channel.close()).catch(() => undefined)
                    return
                }

                const socket = new net.Socket()
                socket.connect(forward.targetPort, forward.targetAddress)
                socket.on('error', e => {
                    console.warn(`[ssh] Could not forward the remote connection to ${forward.targetAddress}:${forward.targetPort}: ${e}`)
                    void Promise.resolve(channel.close()).catch(() => undefined)
                })

                this.setupSocketChannelEvents(channel, socket)
            } catch (err) {
                console.warn('[ssh] Failed to handle incoming TCP channel:', err)
            }
        })

        client.x11ChannelOpen$.subscribe(async event => {
            try {
                // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
                const displaySpec = (this.config.x11Display || process.env.DISPLAY) ?? 'localhost:0'

                if (!(this.client instanceof russh.AuthenticatedSSHClient)) {
                    return
                }

                const channel = await this.client.activateChannel(event.channel)
                if (this.closed || !this.x11ForwardingEnabled && !this.options.x11) {
                    if (!this.closed) {
                        console.warn('[ssh] Rejected unsolicited incoming X11 channel (X11 forwarding is disabled)')
                    }
                    void Promise.resolve(channel.close()).catch(() => undefined)
                    return
                }

                const target = resolveX11DisplaySpec(displaySpec)
                const socket = new net.Socket()
                let channelClosed = false
                const isChannelOrConnClosed = (): boolean => channelClosed || this.closed
                const preConnectCloseSub = channel.closed$.subscribe(() => {
                    channelClosed = true
                    socket.destroy()
                })
                try {
                    await new Promise<void>((resolve, reject) => {
                        socket.on('connect', () => resolve())
                        socket.on('error', e => reject(e))
                        socket.connect(target)
                    })
                    preConnectCloseSub.unsubscribe()
                    if (isChannelOrConnClosed() || socket.destroyed) {
                        socket.destroy()
                        void Promise.resolve(channel.close()).catch(() => undefined)
                        return
                    }
                    this.setupSocketChannelEvents(channel, socket)
                } catch (e) {
                    preConnectCloseSub.unsubscribe()
                    socket.destroy()
                    if (!isChannelOrConnClosed()) {
                        this.emitServiceMessage(`${MSG_X} Could not connect to the X server: ${e}`)
                        this.emitServiceMessage(`    Trying display ${JSON.stringify(target)} (DISPLAY: ${displaySpec})`)
                        if (process.platform === 'win32') {
                            this.emitServiceMessage('    To use X forwarding, you need a local X server, e.g. VcXsrv or Xming')
                        }
                    }
                    void Promise.resolve(channel.close()).catch(() => undefined)
                }
            } catch (err) {
                console.warn('[ssh] Failed to handle incoming X11 channel:', err)
            }
        })

        client.agentChannelOpen$.subscribe(async newChannel => {
            try {
                if (!(this.client instanceof russh.AuthenticatedSSHClient)) {
                    return
                }

                const channel = await this.client.activateChannel(newChannel)
                if (this.closed || !this.options.agentForward) {
                    if (!this.closed) {
                        console.warn('[ssh] Rejected unsolicited incoming SSH agent channel (agent forwarding is disabled)')
                    }
                    void Promise.resolve(channel.close()).catch(() => undefined)
                    return
                }

                let channelClosed = false
                let connectedAgent: russh.SSHAgentStream|null = null
                const closeAgent = (agent: russh.SSHAgentStream|null) => {
                    if (!agent) {
                        return
                    }
                    this.activeAgents.delete(agent)
                    try {
                        void Promise.resolve(agent.close()).catch(() => undefined)
                    } catch { /* already closed */ }
                }
                channel.closed$.subscribe(() => {
                    channelClosed = true
                    closeAgent(connectedAgent)
                    connectedAgent = null
                })

                const spec = await this.getAgentConnectionSpec()
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (!spec || this.closed || channelClosed) {
                    void Promise.resolve(channel.close()).catch(() => undefined)
                    return
                }

                let agent: russh.SSHAgentStream|null = null
                try {
                    agent = await russh.SSHAgentStream.connect(spec)
                } catch (err) {
                    console.warn('[ssh] Failed to connect to SSH agent:', err)
                    void Promise.resolve(channel.close()).catch(() => undefined)
                    return
                }
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (this.closed || channelClosed) {
                    closeAgent(agent)
                    void Promise.resolve(channel.close()).catch(() => undefined)
                    return
                }
                connectedAgent = agent
                this.activeAgents.add(agent)
                const activeAgent = agent
                let toAgentWriteQueue: Promise<void> = Promise.resolve()
                channel.data$.subscribe(data => {
                    toAgentWriteQueue = enqueueWrite(
                        toAgentWriteQueue,
                        () => Promise.resolve(activeAgent.write(data)),
                        () => {
                            closeAgent(activeAgent)
                            void Promise.resolve(channel.close()).catch(() => undefined)
                        },
                    )
                })
                let agentWriteQueue: Promise<void> = Promise.resolve()
                activeAgent.data$.subscribe({
                    next: data => {
                        agentWriteQueue = enqueueWrite(agentWriteQueue, () => channel.write(data), () => undefined)
                    },
                    error: err => {
                        console.warn('[ssh] Agent stream error:', err)
                        closeAgent(activeAgent)
                        void Promise.resolve(channel.close()).catch(() => undefined)
                    },
                    complete: () => {
                        this.activeAgents.delete(activeAgent)
                        agentWriteQueue = agentWriteQueue.then(() =>
                            Promise.resolve(channel.close()).catch(() => undefined),
                        )
                    },
                })
            } catch (err) {
                console.warn('[ssh] Failed to handle incoming agent channel:', err)
            }
        })
    }

    private setupSocketChannelEvents (channel: russh.Channel, socket: net.Socket): void {
        channel.data$.subscribe({
            next: data => {
                if (socket.destroyed || !socket.writable) {
                    void Promise.resolve(channel.close()).catch(() => undefined)
                    return
                }
                if (socket.writableLength > 32 * 1024 * 1024) {
                    console.warn('[ssh] Forwarded socket write buffer exceeded 32 MiB; closing slow consumer')
                    socket.destroy()
                    void Promise.resolve(channel.close()).catch(() => undefined)
                    return
                }
                socket.write(data)
            },
            error: err => {
                console.error('channel data error:', err)
                socket.destroy()
            },
        })

        // Serialize the socket -> channel direction as well: concurrent calls
        // to russh's async `channel.write()` are not guaranteed to stay in
        // order. `data` is a view into a pooled Buffer that Node reuses for
        // the next chunk, so copy it before the queued write runs later.
        // Pause the local socket while the queue is deep so a fast producer
        // cannot grow the promise chain without bound.
        let writeQueue = Promise.resolve()
        let queuedWrites = 0
        socket.on('data', data => {
            const buffer = Buffer.from(data)
            queuedWrites++
            if (queuedWrites >= MAX_QUEUED_SOCKET_WRITES) {
                socket.pause()
            }
            writeQueue = enqueueWrite(writeQueue, () => channel.write(buffer), err => {
                console.error('channel write error:', err)
                socket.destroy()
            }).finally(() => {
                queuedWrites--
                if (!socket.destroyed && queuedWrites < MAX_QUEUED_SOCKET_WRITES) {
                    socket.resume()
                }
            })
        })

        channel.eof$.subscribe(() => socket.end())

        channel.closed$.subscribe(() => socket.destroy())

        socket.on('error', () => {
            void Promise.resolve(channel.close()).catch(() => undefined)
        })

        socket.on('close', () => {
            writeQueue = writeQueue.then(() => Promise.resolve(channel.close()).catch(() => undefined))
        })

        socket.on('end', () => {
            writeQueue = writeQueue.then(() => Promise.resolve(channel.eof()).catch(() => undefined))
        })
    }

    // ── shell channels ────────────────────────────────────────────────────

    async openShellChannel (options: { x11: boolean, command?: string|null }, ownerWebContentsId?: number): Promise<string> {
        const client = this.client
        if (!(client instanceof russh.AuthenticatedSSHClient)) {
            throw new Error('Cannot open shell channel before auth')
        }
        const ch = await client.activateChannel(await client.openSessionChannel())
        if (this.closed) {
            void Promise.resolve(ch.close()).catch(() => undefined)
            throw new Error('SSH connection closed')
        }
        try {
            await ch.requestPTY('xterm-256color', {
                columns: 80,
                rows: 24,
                pixHeight: 0,
                pixWidth: 0,
            })
            if (options.x11) {
                await ch.requestX11Forwarding({
                    singleConnection: false,
                    authProtocol: 'MIT-MAGIC-COOKIE-1',
                    authCookie: crypto.randomBytes(16).toString('hex'),
                    screenNumber: 0,
                })
                this.x11ForwardingEnabled = true
            }
            if (this.options.agentForward) {
                await ch.requestAgentForwarding()
            }
            if (options.command) {
                await ch.requestExec(options.command)
            } else {
                await ch.requestShell()
            }
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.closed || ownerWebContentsId !== undefined && !this.attachers.has(ownerWebContentsId)) {
                throw new Error('SSH connection closed')
            }
        } catch (err) {
            void Promise.resolve(ch.close()).catch(() => undefined)
            throw err
        }

        const chId = uuidv4().toString()
        const queue = new DataQueue(data => this.emitChannel(chId, 'data', data), {
            maxBufferBytes: 16 * 1024 * 1024,
        })
        // Buffer early output and eof/closed until the renderer receives chId
        // and wires its IPC listeners (`ssh:ch-ready`), preventing lost MOTD
        // chunks, leaked inFlight bytes, or missed quick-exit zombie tabs.
        queue.setDeliveryPaused(true)
        const entry: ChannelEntry = {
            channel: ch,
            queue,
            writeQueue: Promise.resolve(),
            readyOwners: new Set<number>(),
            eofReceived: false,
            closedReceived: false,
            owners: ownerWebContentsId !== undefined ? [ownerWebContentsId] : [],
        }
        this.channels.set(chId, entry)

        ch.data$.subscribe(data => entry.queue.push(data))
        ch.eof$.subscribe(() => {
            entry.eofReceived = true
            // Hold EOF while no ready owning renderer is attached (cross-window transfer gap)
            // so buffered tail output and EOF are replayed once the target attaches.
            if (this.isChannelOwnerReady(entry)) {
                entry.eofReceived = false
                entry.queue.flush()
                this.emitChannel(chId, 'eof')
            }
        })
        ch.closed$.subscribe(() => {
            entry.closedReceived = true
            if (this.isChannelOwnerReady(entry)) {
                entry.closedReceived = false
                entry.queue.flush()
                entry.queue.stop()
                this.emitChannel(chId, 'closed')
                this.channels.delete(chId)
            }
        })

        return chId
    }

    private flushChannelTerminalEvents (chId: string, entry: ChannelEntry): void {
        if (!this.isChannelOwnerReady(entry)) {
            return
        }
        if (entry.eofReceived) {
            entry.eofReceived = false
            entry.queue.flush()
            this.emitChannel(chId, 'eof')
        }
        if (entry.closedReceived) {
            entry.closedReceived = false
            entry.queue.flush()
            entry.queue.stop()
            this.emitChannel(chId, 'closed')
            this.channels.delete(chId)
        }
    }

    markChannelReady (chId: string, senderWebContentsId?: number): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            return
        }
        const ownerId = senderWebContentsId ?? this.activeChannelOwner(entry)
        if (ownerId !== undefined) {
            entry.readyOwners.add(ownerId)
        }
        if (this.isChannelOwnerReady(entry)) {
            entry.queue.resumeDelivery()
            this.flushChannelTerminalEvents(chId, entry)
        }
    }

    private cancelChannelGrace (entry: ChannelEntry): void {
        if (entry.graceTimer) {
            clearTimeout(entry.graceTimer)
            entry.graceTimer = undefined
        }
    }

    private armChannelGrace (chId: string, entry: ChannelEntry): void {
        if (Boolean(entry.graceTimer) || entry.owners.length > 0 || this.closed) {
            return
        }
        entry.graceTimer = setTimeout(() => {
            entry.graceTimer = undefined
            if (this.channels.get(chId) === entry && !entry.owners.length) {
                this.closeChannel(chId)
            }
        }, GRACE_PERIOD_MS)
        entry.graceTimer.unref()
    }

    setChannelOwner (chId: string, ownerWebContentsId: number, pauseUntilReady = false): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            return
        }
        this.cancelChannelGrace(entry)
        entry.owners.push(ownerWebContentsId)
        if (pauseUntilReady) {
            // Pause delivery until the newly attaching renderer finishes
            // `shell.wire()` and sends `ssh:ch-ready`, eliminating the
            // cross-process race between `ssh:attach` and listener wiring.
            entry.readyOwners.delete(ownerWebContentsId)
            entry.queue.setDeliveryPaused(true)
        }
    }

    detachChannelOwner (chId: string, senderWebContentsId: number): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            return
        }
        // Remove only one ref-counted claim for this window so a same-window
        // handoff does not strip the newly attached proxy's claim.
        const idx = entry.owners.lastIndexOf(senderWebContentsId)
        if (idx !== -1) {
            entry.owners.splice(idx, 1)
        }
        if (!entry.owners.includes(senderWebContentsId)) {
            entry.readyOwners.delete(senderWebContentsId)
        }
        if (!this.isChannelOwnerReady(entry)) {
            entry.queue.setDeliveryPaused(true)
            if (!entry.owners.length) {
                this.armChannelGrace(chId, entry)
            }
        } else {
            entry.queue.resumeDelivery()
            this.flushChannelTerminalEvents(chId, entry)
        }
    }

    closeChannelForSender (chId: string, senderWebContentsId: number): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            return
        }
        const idx = entry.owners.lastIndexOf(senderWebContentsId)
        if (idx === -1) {
            // Foreign window cannot close a channel it does not own.
            if (entry.owners.length > 0) {
                return
            }
            this.closeChannel(chId)
            return
        }
        entry.owners.splice(idx, 1)
        if (!entry.owners.includes(senderWebContentsId)) {
            entry.readyOwners.delete(senderWebContentsId)
        }
        if (!entry.owners.length) {
            this.closeChannel(chId)
            return
        }
        if (this.isChannelOwnerReady(entry)) {
            entry.queue.resumeDelivery()
            this.flushChannelTerminalEvents(chId, entry)
        } else {
            entry.queue.setDeliveryPaused(true)
        }
    }

    channelExists (chId: string): boolean {
        return this.channels.has(chId)
    }

    writeChannel (chId: string, data: Uint8Array): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            return
        }
        // Chain onto the channel's queue so only one native write is in flight
        // at a time. A closed channel is a normal race, so log it at debug
        // level instead of spamming the error log.
        entry.writeQueue = enqueueWrite(entry.writeQueue, () => entry.channel.write(data), err => {
            console.debug('channel write error:', err)
        })
    }

    /**
     * Calls `done` once every byte written to the channel so far has been
     * handed to the transport. Bulk producers (ZMODEM uploads) use it to pace
     * themselves: the connection is shared with SFTP, so an unbounded write
     * backlog starves every other operation on it.
     */
    drainChannel (chId: string, done: () => void): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            done()
            return
        }
        entry.writeQueue.then(done)
    }

    resizeChannel (chId: string, columns: number, rows: number): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            return
        }
        try {
            void Promise.resolve(entry.channel.resizePTY({ columns, rows, pixHeight: 0, pixWidth: 0 })).catch(() => undefined)
        } catch { /* channel may have just closed */ }
    }

    ackChannelData (chId: string, length: number): void {
        this.channels.get(chId)?.queue.ack(length)
    }

    closeChannel (chId: string): void {
        const entry = this.channels.get(chId)
        if (!entry) {
            return
        }
        this.cancelChannelGrace(entry)
        this.channels.delete(chId)
        entry.queue.stop()
        try {
            void Promise.resolve(entry.channel.close()).catch(() => undefined)
        } catch { /* already gone */ }
    }

    resetInFlight (senderWebContentsId: number, chId?: string): void {
        if (chId) {
            const entry = this.channels.get(chId)
            if (entry && this.activeChannelOwner(entry) === senderWebContentsId && entry.readyOwners.has(senderWebContentsId)) {
                entry.queue.resumeDelivery()
                this.flushChannelTerminalEvents(chId, entry)
            }
            return
        }
        for (const [id, entry] of [...this.channels.entries()]) {
            if (this.activeChannelOwner(entry) === senderWebContentsId && entry.readyOwners.has(senderWebContentsId)) {
                entry.queue.resumeDelivery()
                this.flushChannelTerminalEvents(id, entry)
            }
        }
    }

    setDeliveryPaused (paused: boolean): void {
        for (const entry of this.channels.values()) {
            entry.queue.setDeliveryPaused(paused)
        }
    }

    // ── SFTP ──────────────────────────────────────────────────────────────

    async openSFTP (ownerWebContentsId?: number): Promise<string> {
        const client = this.client
        if (!(client instanceof russh.AuthenticatedSSHClient)) {
            throw new Error('Cannot open SFTP session before auth')
        }
        const sftpId = await this.sftp.open(client, ownerWebContentsId)
        if (this.closed || ownerWebContentsId !== undefined && !this.attachers.has(ownerWebContentsId)) {
            this.sftp.close(sftpId)
            throw new Error('SSH connection closed')
        }
        return sftpId
    }

    /** Release SFTP handles and shell channels solely owned by a closed/crashed window. */
    releaseWindowResources (webContentsId: number): void {
        this.sftp.closeByOwner(webContentsId)
        for (const [chId, entry] of [...this.channels.entries()]) {
            if (!entry.owners.includes(webContentsId)) {
                continue
            }
            entry.owners = entry.owners.filter(id => id !== webContentsId)
            entry.readyOwners.delete(webContentsId)
            if (!entry.owners.length) {
                this.closeChannel(chId)
            } else if (this.isChannelOwnerReady(entry)) {
                entry.queue.resumeDelivery()
                this.flushChannelTerminalEvents(chId, entry)
            } else {
                entry.queue.setDeliveryPaused(true)
            }
        }
    }

    private cleanupResources (): void {
        this.savedPassword = undefined
        for (const fw of this.forwardedPorts) {
            fw.stopLocalListener()
        }
        this.forwardedPorts = []
        for (const agent of this.activeAgents) {
            try {
                void Promise.resolve(agent.close()).catch(() => undefined)
            } catch { /* already closed */ }
        }
        this.activeAgents.clear()
        for (const entry of this.channels.values()) {
            this.cancelChannelGrace(entry)
            entry.queue.stop()
            try {
                void Promise.resolve(entry.channel.close()).catch(() => undefined)
            } catch { /* already gone */ }
        }
        this.channels.clear()
        this.sftp.dispose()
        if (this.client) {
            const client = this.client
            this.client = null
            try {
                void Promise.resolve(client.disconnect()).catch(() => undefined)
            } catch {
                // russh may throw SendError when closing an already-closed connection
            }
        }
    }

    /** Release one renderer's SFTP context without closing the shared channel. */
    closeSFTP (sftpId: string): void {
        this.sftp.close(sftpId)
    }

    async sftpOp (sftpId: string, op: string, args: any[]): Promise<any> {
        return this.sftp.op(sftpId, op, args)
    }

    async sftpHandleRead (sftpId: string, handleId: string): Promise<Buffer> {
        return this.sftp.readHandle(sftpId, handleId)
    }

    async sftpHandleWrite (sftpId: string, handleId: string, chunk: Uint8Array): Promise<void> {
        return this.sftp.writeHandle(sftpId, handleId, chunk)
    }

    async sftpHandleClose (sftpId: string, handleId: string): Promise<void> {
        return this.sftp.closeHandle(sftpId, handleId)
    }

    // ── teardown ──────────────────────────────────────────────────────────

    cancelGrace (): void {
        if (this.graceTimer) {
            clearTimeout(this.graceTimer)
            this.graceTimer = null
        }
    }

    /** Starts the abandoned-connection countdown (no-op if attachers remain). */
    armGrace (): void {
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
        if (this.graceTimer || this.closed || this.attachers.size || this.dependents.size) {
            return
        }
        this.graceTimer = setTimeout(() => {
            this.graceTimer = null
            if (!this.attachers.size && !this.dependents.size && !this.closed) {
                this.destroy()
            }
        }, GRACE_PERIOD_MS)
        this.graceTimer.unref()
    }

    destroy (): void {
        if (this.destroying || this.closed) {
            return
        }
        this.destroying = true
        this.closed = true
        this.cancelGrace()
        this.rejectPendingCallbacks('SSH connection closed')
        this.cleanupResources()

        if (this.jumpConnectionId) {
            const jump = this.manager.getConnection(this.jumpConnectionId)
            if (jump) {
                jump.dependents.delete(this.id)
                jump.armGrace()
            }
        }

        this.emit('destroyed')
        this.manager.dropConnection(this.id)
    }
}

export class SSHConnectionManager {
    private connections: Record<string, SSHConnection|undefined> = Object.create(null)

    init (app: Application): void {
        ipcMain.on('ssh:spawn', (event, options: SSHConnectionOptions, config: SSHConfigSnapshot, jumpConnectionId: string|null) => {
            const id = uuidv4().toString()
            event.returnValue = id
            const conn = new SSHConnection(id, app, this, options, config, jumpConnectionId ?? null)
            conn.addAttacher(event.sender.id)
            conn.owner = event.sender.id
            this.connections[id] = conn
            void conn.connect()
        })

        ipcMain.on('ssh:attach', (event, id, channelId?: string) => {
            const conn = this.connections[id]
            // Only allow attaching to an authenticated/open connection so an
            // in-flight auth dialog cannot be hijacked across tabs.
            if (!conn || conn.closed || !conn.open || channelId && !conn.channelExists(channelId)) {
                event.returnValue = null
                return
            }
            const senderId = event.sender.id
            conn.addAttacher(senderId)
            if (channelId) {
                conn.setChannelOwner(channelId, senderId, true)
            }
            conn.cancelGrace()
            event.returnValue = {
                open: conn.open,
                authUsername: conn.authUsername,
                usedPrivateKey: conn.activePrivateKey,
                forwardedPorts: conn.listForwardedPorts(),
            }
            // Defer callback handoff and any already-ready channel resume by
            // one tick so the renderer finishes wire() after sendSync returns.
            setImmediate(() => {
                if (!conn.closed && conn.attachers.has(senderId)) {
                    conn.resetInFlight(senderId, channelId)
                    conn.handoffOwner(senderId)
                }
            })
        })

        ipcMain.on('ssh:detach', (event, id) => {
            const conn = this.connections[id]
            if (!conn) {
                return
            }
            if (conn.removeAttacher(event.sender.id)) {
                if (conn.owner === event.sender.id) {
                    conn.handoffOwner([...conn.attachers].pop() ?? null)
                }
                if (!conn.attachers.size) {
                    if (!conn.open && !conn.dependents.size) {
                        conn.destroy()
                        return
                    }
                    conn.setDeliveryPaused(true)
                }
            }
            conn.armGrace()
        })

        ipcMain.on('ssh:kill', (event, id) => {
            const conn = this.connections[id]
            if (!conn || conn.closed) {
                return
            }
            // A window closing its last shell on a SHARED connection must only
            // drop its own claim — the connection may still be used by other
            // windows (e.g. after a cross-window drag, the destination window's
            // duplicate facade shares the same connection as the source window's
            // remaining tabs). Killing it unconditionally tears the connection
            // down underneath every other window. A jump host also stays alive
            // while a transferred connection still depends on its transport.
            if (conn.removeAttacher(event.sender.id) && conn.owner === event.sender.id) {
                conn.handoffOwner([...conn.attachers].pop() ?? null)
            }
            if (conn.attachers.size === 0 && !conn.dependents.size) {
                conn.destroy()
            } else {
                conn.cancelGrace()
            }
        })

        ipcMain.on('ssh:ch-write', (_event, connId, chId, data) => {
            this.connections[connId]?.writeChannel(chId, data)
        })

        // Sent on the same ordered IPC stream as the writes above, so the main
        // process cannot observe it before them. The reply is addressed to the
        // requesting window only.
        ipcMain.on('ssh:ch-drain', (event, connId, chId, token) => {
            const reply = (): void => {
                if (!event.sender.isDestroyed()) {
                    event.sender.send(`ssh:${connId}:ch:${chId}:drained`, token)
                }
            }
            const connection = this.connections[connId]
            if (connection) {
                connection.drainChannel(chId, reply)
            } else {
                reply()
            }
        })

        ipcMain.on('ssh:ch-resize', (_event, connId, chId, columns, rows) => {
            this.connections[connId]?.resizeChannel(chId, columns, rows)
        })

        ipcMain.on('ssh:ch-ack', (_event, connId, chId, length) => {
            this.connections[connId]?.ackChannelData(chId, length)
        })

        ipcMain.on('ssh:ch-ready', (event, connId, chId) => {
            this.connections[connId]?.markChannelReady(chId, event.sender.id)
        })

        ipcMain.on('ssh:ch-detach', (event, connId, chId) => {
            this.connections[connId]?.detachChannelOwner(chId, event.sender.id)
        })

        ipcMain.on('ssh:ch-close', (event, connId, chId) => {
            this.connections[connId]?.closeChannelForSender(chId, event.sender.id)
        })

        ipcMain.on('ssh:cb-response', (_event, connId, cbId, payload) => {
            this.connections[connId]?.handleCallbackResponse(cbId, payload)
        })

        ipcMain.handle('ssh:open-shell', (event, connId, options) => {
            const conn = this.connections[connId]
            if (!conn) {
                throw new Error('Connection is gone')
            }
            return conn.openShellChannel(options, event.sender.id)
        })

        ipcMain.handle('ssh:forward-add', async (_event, connId, fw: ForwardedPortConfig) => {
            const conn = this.connections[connId]
            if (!conn) {
                return { ok: false, error: 'Connection is gone' }
            }
            try {
                await conn.addPortForward(new ForwardedPortHost(fw))
                return { ok: true }
            } catch (e) {
                return { ok: false, error: String(e) }
            }
        })

        ipcMain.handle('ssh:forward-remove', async (_event, connId, fw: ForwardedPortConfig) => {
            const conn = this.connections[connId]
            if (!conn) {
                return { ok: false, error: 'Connection is gone' }
            }
            try {
                await conn.removePortForward(fw)
                return { ok: true }
            } catch (e) {
                return { ok: false, error: String(e) }
            }
        })

        ipcMain.handle('ssh:sftp-open', async (event, connId) => {
            const conn = this.connections[connId]
            if (!conn) {
                throw new Error('Connection is gone')
            }
            return conn.openSFTP(event.sender.id)
        })

        ipcMain.handle('ssh:sftp-op', (_event, connId, sftpId, op, args) => {
            const conn = this.connections[connId]
            if (!conn) {
                throw new Error('Connection is gone')
            }
            return conn.sftpOp(sftpId, op, args)
        })

        ipcMain.handle('ssh:sftp-close', (_event, connId, sftpId) => {
            this.connections[connId]?.closeSFTP(sftpId)
        })

        ipcMain.handle('ssh:sftp-handle-read', (_event, connId, sftpId, handleId) => {
            const conn = this.connections[connId]
            if (!conn) {
                throw new Error('Connection is gone')
            }
            return conn.sftpHandleRead(sftpId, handleId)
        })

        ipcMain.handle('ssh:sftp-handle-write', (_event, connId, sftpId, handleId, chunk) => {
            const conn = this.connections[connId]
            if (!conn) {
                throw new Error('Connection is gone')
            }
            return conn.sftpHandleWrite(sftpId, handleId, chunk)
        })

        ipcMain.handle('ssh:sftp-handle-close', async (_event, connId, sftpId, handleId) => {
            const conn = this.connections[connId]
            if (!conn) {
                return
            }
            await conn.sftpHandleClose(sftpId, handleId)
        })
    }

    getConnection (id: string): SSHConnection|undefined {
        return this.connections[id]
    }

    dropConnection (id: string): void {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete this.connections[id]
    }

    /** Drops one window's claims; abandoned connections die after the grace period. */
    windowClosed (webContentsId: number): void {
        for (const conn of Object.values(this.connections)) {
            if (!conn) {
                continue
            }
            conn.releaseWindowResources(webContentsId)
            if (conn.dropAttacher(webContentsId)) {
                if (conn.owner === webContentsId) {
                    conn.handoffOwner([...conn.attachers].pop() ?? null)
                }
                if (!conn.attachers.size) {
                    if (!conn.open && !conn.dependents.size) {
                        conn.destroy()
                        continue
                    }
                    conn.setDeliveryPaused(true)
                }
                conn.armGrace()
            }
        }
    }

    destroyAll (): void {
        for (const conn of Object.values(this.connections)) {
            conn?.destroy()
        }
    }
}
