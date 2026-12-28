import colors from 'ansi-colors'
import { Injectable } from '@angular/core'
import { TerminalDecorator, BaseTerminalTabComponent, XTermFrontend, SessionMiddleware } from 'tabby-terminal'
import { SSHProfile, SSHTabComponent, PasswordStorageService } from 'tabby-ssh'

const SUDO_PROMPT_MARKER = '[sudo'
// Strip ANSI CSI (including 8-bit C1 0x9b) / OSC / 2-byte escape sequences before matching the trailing line.
const ANSI_ESCAPE_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g
// Reject chunks containing conceal (SGR 8, including leading-zero variants like
// `\x1b[08m`) anywhere in the chunk, and reject erase/cursor-move escapes on the
// trailing sudo prompt line itself (while allowing shells like zsh/fish/starship
// to emit `\x1b[K` before command output earlier in the same chunk).
const CONCEAL_ANSI_RE = /(?:\x1b\[|\x9b)(?:[0-9;]*;)?0*8(?:;[0-9;]*)?m/
const CURSOR_ERASE_ANSI_RE = /(?:\x1b\[|\x9b)(?:[0-2]?[KJ]|[0-9;]*[ABCDEFGHfsuXPd`])|\x1b[78]/
// Match a standalone sudo invocation in the user's recent typed command line,
// including optional env assignments, wrapper keywords, or explicit paths.
const SUDO_COMMAND_RE = /(?:^|[;&|]\s*)(?:(?:then|do|else|time|env|command|nohup|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*(?:\/\S*\/)?sudo(?:\s|$)/
const SUDO_COMMAND_CONTEXT_TTL_MS = 30_000
// Multi-language sudo prompt patterns
// Each pattern captures the username in a capture group (empty for sudo-rs).
// Deliberately omit `/m`: only the final active line of a chunk may trigger
// password paste, so multiline logs/MOTDs containing a sudo line followed by a
// normal prompt cannot arm password injection.
const SUDO_PROMPT_PATTERNS: RegExp[] = [
    // Traditional sudo patterns (with username)
    // English: [sudo] password for username:
    /^\[sudo\] password for ([^:]+):\s*$/i,
    // German: [sudo] Passwort für username:
    /^\[sudo\] Passwort für ([^:]+):\s*$/i,
    // French: [sudo] Mot de passe de username :
    /^\[sudo\] Mot de passe de ([^:]+)\s+:\s*$/i,
    // Spanish: [sudo] contraseña para username:
    /^\[sudo\] [Cc]ontraseña para ([^:]+):\s*$/i,
    // Portuguese: [sudo] senha para username:
    /^\[sudo\] [Ss]enha para ([^:]+):\s*$/i,
    // Italian: [sudo] password di username:
    /^\[sudo\] [Pp]assword di ([^:]+):\s*$/i,
    // Simplified Chinese: [sudo] username 的密码：
    /^\[sudo\] ([^\s]+) 的密码[：:]\s*$/i,
    // Traditional Chinese: [sudo] username 的密碼：
    /^\[sudo\] ([^\s]+) 的密碼[：:]\s*$/i,
    // Japanese: [sudo] username のパスワード:
    /^\[sudo\] ([^\s]+) のパスワード[：:]\s*$/i,
    // Korean: [sudo] username 암호:
    /^\[sudo\] ([^\s]+) 암호[：:]\s*$/i,
    // Russian: [sudo] пароль для username:
    /^\[sudo\] пароль для ([^:]+):\s*$/i,
    // Polish: [sudo] hasło użytkownika username:
    /^\[sudo\] hasło użytkownika ([^:]+):\s*$/i,
    // Turkish: [sudo] username için parola:
    /^\[sudo\] ([^\s]+) için parola:\s*$/i,
    // Czech: [sudo] heslo pro username:
    /^\[sudo\] [Hh]eslo pro ([^:]+):\s*$/i,
    // Swedish: [sudo] lösenord för username:
    /^\[sudo\] lösenord för ([^:]+):\s*$/i,
    // Danish: [sudo] adgangskode for username:
    /^\[sudo\] adgangskode for ([^:]+):\s*$/i,
    // Indonesian: [sudo] kata sandi untuk username:
    /^\[sudo\] kata sandi untuk ([^:]+):\s*$/i,
    // Ukrainian: [sudo] пароль до username:
    /^\[sudo\] пароль до ([^:]+):\s*$/i,
    // Croatian: [sudo] lozinka za username:
    /^\[sudo\] lozinka za ([^:]+):\s*$/i,

    // sudo-rs pattern (no username displayed, use empty capture group)
    // Matches: [sudo: authenticate] <password word>:
    /^\[sudo: authenticate\] .+?[：:]\s*$/i,
]

const PENDING_PASSWORD_TTL_MS = 15_000

export class AutoSudoPasswordMiddleware extends SessionMiddleware {
    private pendingPasswordToPaste: string | null = null
    private pendingTimer: ReturnType<typeof setTimeout>|null = null
    private promptGeneration = 0
    private closed = false
    private typedCommandBuffer = ''
    private lastSudoCommandAt = 0
    private pasteHint = `${colors.black.bgBlackBright(' Tabby ')} ${colors.gray('Press Enter to paste saved password')}`
    private pasteHintLength = colors.stripColor(this.pasteHint).length
    // Cache the last matched pattern index for performance optimization
    private lastMatchedPatternIndex = 0

    constructor (
        private profile: SSHProfile,
        private ps: PasswordStorageService,
    ) { super() }

    private disarmPending (clearHint = false): void {
        if (this.pendingTimer) {
            clearTimeout(this.pendingTimer)
            this.pendingTimer = null
        }
        if (this.pendingPasswordToPaste !== null) {
            this.pendingPasswordToPaste = null
            if (clearHint) {
                const backspaces = Buffer.alloc(this.pasteHintLength, 8)
                const spaces = Buffer.alloc(this.pasteHintLength, 32)
                this.outputToTerminal.next(Buffer.concat([backspaces, spaces, backspaces]))
            }
        }
    }

    override close (): void {
        this.closed = true
        this.promptGeneration++
        this.disarmPending()
        super.close()
    }

    feedFromSession (data: Buffer): void {
        // Any subsequent remote output (e.g. streaming logs/MOTD/curl) invalidates
        // an armed sudo prompt so spoofed output cannot trick the user into
        // pasting their password into an ordinary shell prompt later.
        this.promptGeneration++
        if (this.pendingPasswordToPaste !== null) {
            this.disarmPending()
        }
        const text = data.toString('utf-8')
        if (!text.toLowerCase().includes(SUDO_PROMPT_MARKER)) {
            this.outputToTerminal.next(data)
            return
        }
        if (CONCEAL_ANSI_RE.test(text)) {
            this.outputToTerminal.next(data)
            return
        }
        const rawLines = text.split(/[\r\n]/)
        const rawTrailingLine = rawLines[rawLines.length - 1]
        if (CURSOR_ERASE_ANSI_RE.test(rawTrailingLine)) {
            this.outputToTerminal.next(data)
            return
        }
        const cleaned = text.replace(ANSI_ESCAPE_RE, '')
        const lines = cleaned.split(/[\r\n]/)
        const trailingLine = lines[lines.length - 1]
        if (!trailingLine.toLowerCase().includes(SUDO_PROMPT_MARKER)) {
            this.outputToTerminal.next(data)
            return
        }
        // Try patterns starting from the last successful match for better performance
        const patternCount = SUDO_PROMPT_PATTERNS.length
        for (let i = 0; i < patternCount; i++) {
            const idx = (this.lastMatchedPatternIndex + i) % patternCount
            const pattern = SUDO_PROMPT_PATTERNS[idx]
            const match = pattern.exec(trailingLine)
            if (match) {
                this.lastMatchedPatternIndex = idx // Remember this pattern for next time
                // Require a recent user-typed `sudo` command for ALL sudo
                // prompts so spoofed remote output or nested SSH sessions
                // cannot trick Tabby into pasting the outer SSH password.
                if (Date.now() - this.lastSudoCommandAt > SUDO_COMMAND_CONTEXT_TTL_MS) {
                    break
                }
                const username = match[1] || this.profile.options.user
                const gen = this.promptGeneration
                void this.handlePrompt(username, gen).catch(() => undefined)
                break
            }
        }
        this.outputToTerminal.next(data)
    }

    feedFromTerminal (data: Buffer): void {
        // Ignore terminal focus reports (ESC[I / ESC[O) so window focus changes
        // neither disarm a pending password prompt nor invalidate an in-flight lookup.
        const isFocusReport = data.length === 3 && data[0] === 0x1b && data[1] === 0x5b && (data[2] === 0x49 || data[2] === 0x4f)
        if (isFocusReport) {
            this.outputToSession.next(data)
            return
        }
        if (this.pendingPasswordToPaste !== null) {
            const pw = this.pendingPasswordToPaste
            this.disarmPending(true)
            if (data.length === 1 && data[0] === 13) { // Enter key
                this.outputToSession.next(Buffer.from(pw + '\n'))
                return
            }
        }
        // Any real user keystroke invalidates an in-flight async keychain
        // lookup so a late password load cannot arm Enter-to-paste after the
        // user already started typing manually.
        this.promptGeneration++
        this.trackTypedCommand(data)
        this.outputToSession.next(data)
    }

    private trackTypedCommand (data: Buffer): void {
        // Strip ANSI escape sequences (such as bracketed-paste wrappers
        // `\x1b[200~`/`\x1b[201~` and cursor-movement arrows) so pasted `sudo`
        // commands remain recognizable in the command buffer.
        const str = data.toString('utf-8').replace(ANSI_ESCAPE_RE, '')
        for (const ch of str) {
            if (ch === '\r' || ch === '\n') {
                if (SUDO_COMMAND_RE.test(this.typedCommandBuffer.trim())) {
                    this.lastSudoCommandAt = Date.now()
                }
                this.typedCommandBuffer = ''
            } else if (ch === '\x03' || ch === '\x15') {
                // Ctrl+C / Ctrl+U clears the current command line
                this.typedCommandBuffer = ''
            } else if (ch === '\x7f' || ch === '\b') {
                this.typedCommandBuffer = this.typedCommandBuffer.slice(0, -1)
            } else if (ch >= ' ' && this.typedCommandBuffer.length < 512) {
                this.typedCommandBuffer += ch
            }
        }
    }

    async handlePrompt (username: string, generation = this.promptGeneration): Promise<void> {
        const pw = await this.loadPassword(username)
        if (!pw || this.closed || generation !== this.promptGeneration) {
            return
        }
        this.outputToTerminal.next(Buffer.from(this.pasteHint))
        this.pendingPasswordToPaste = pw
        this.pendingTimer = setTimeout(() => {
            this.disarmPending(true)
        }, PENDING_PASSWORD_TTL_MS)
    }

    async loadPassword (username: string): Promise<string| null> {
        if (this.profile.options.user !== username) {
            return null
        }
        return this.ps.loadPassword(this.profile, username)
    }
}

@Injectable()
export class AutoSudoPasswordDecorator extends TerminalDecorator {
    private attachTimers = new Map<BaseTerminalTabComponent<any>, ReturnType<typeof setTimeout>>()
    private attachedSessions = new WeakSet()

    constructor (
        private ps: PasswordStorageService,
    ) {
        super()
    }

    private attachToSession (tab: SSHTabComponent) {
        if (!tab.session || this.attachedSessions.has(tab.session)) {
            return
        }
        this.attachedSessions.add(tab.session)
        tab.session.middleware.unshift(new AutoSudoPasswordMiddleware(tab.profile, this.ps))
    }

    attach (tab: BaseTerminalTabComponent<any>): void {
        if (!(tab.frontend instanceof XTermFrontend) || !(tab instanceof SSHTabComponent)) {
            return
        }

        const timer = setTimeout(() => {
            this.attachTimers.delete(tab)
            this.attachToSession(tab)
            this.subscribeUntilDetached(tab, tab.sessionChanged$.subscribe(() => {
                this.attachToSession(tab)
            }))
        })
        this.attachTimers.set(tab, timer)
    }

    detach (tab: BaseTerminalTabComponent<any>): void {
        const timer = this.attachTimers.get(tab)
        if (timer) {
            clearTimeout(timer)
            this.attachTimers.delete(tab)
        }
        super.detach(tab)
    }
}
