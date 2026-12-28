import { Subject, Observable } from 'rxjs'
import { SessionMiddleware } from '../api/middleware'

const OSCPrefix = Buffer.from('\x1b]')
const OSC52Prefix = Buffer.from('\x1b]52;')
const OSCSuffixes = [Buffer.from('\x07'), Buffer.from('\x1b\\')]
const MAX_OSC_BUFFER = 64 * 1024
// OSC 52 clipboard payloads (base64) routinely exceed 64 KiB in neovim/tmux;
// allow up to 2 MiB (~1.5 MiB UTF-8) specifically for OSC 52 while keeping
// generic/unknown unterminated OSC sequences capped at 64 KiB.
const MAX_OSC52_BUFFER = 2 * 1024 * 1024
const UNC_PATH_RE = /^[\\/]{2}/
const SAFE_TITLE_PATH_RE = /^(?:~(?:[\\/]|$)|\/|[a-zA-Z]:[\\/])/

export class OSCProcessor extends SessionMiddleware {
    get cwdReported$ (): Observable<string> { return this.cwdReported }
    get copyRequested$ (): Observable<string> { return this.copyRequested }
    get titleCWDReported$ (): Observable<string> { return this.titleCWDReported }

    private cwdReported = new Subject<string>()
    private buffer: Buffer | null = null
    private copyRequested = new Subject<string>()
    private titleCWDReported = new Subject<string>()

    feedFromSession (data: Buffer): void {
        // Prepend any buffered data from previous chunks
        if (this.buffer) {
            data = Buffer.concat([this.buffer, data])
            this.buffer = null
        }

        let startIndex = 0
        const processedData: Buffer[] = []

        while (startIndex < data.length) {
            const prefixIndex = data.indexOf(OSCPrefix, startIndex)

            if (prefixIndex === -1) {
                // If the chunk ends on a bare ESC (0x1b), hold a copied 1-byte
                // buffer so a split `\x1b` + `]` across packet boundaries still
                // matches without pinning the parent chunk buffer in memory.
                if (data[data.length - 1] === 0x1b) {
                    if (data.length - 1 > startIndex) {
                        processedData.push(data.subarray(startIndex, data.length - 1))
                    }
                    this.buffer = Buffer.from([0x1b])
                } else if (startIndex < data.length) {
                    processedData.push(data.subarray(startIndex))
                }
                break
            }

            // Pass data before this OSC sequence
            if (prefixIndex > startIndex) {
                processedData.push(data.subarray(startIndex, prefixIndex))
            }

            // Look for suffix after the prefix
            const suffixSearchStart = prefixIndex + OSCPrefix.length
            let foundSuffix: [Buffer, number] | null = null

            for (const suffix of OSCSuffixes) {
                const suffixIndex = data.indexOf(suffix, suffixSearchStart)
                if (suffixIndex !== -1) {
                    if (!foundSuffix || suffixIndex < foundSuffix[1]) {
                        foundSuffix = [suffix, suffixIndex]
                    }
                }
            }

            if (!foundSuffix) {
                // No suffix found - copy the remainder and wait for next chunk,
                // capped so an unterminated ESC ] cannot grow unboundedly and
                // wedge terminal output or pin large parent buffers.
                const remainder = data.subarray(prefixIndex)
                const isOSC52 = remainder.length >= OSC52Prefix.length
                    ? remainder.subarray(0, OSC52Prefix.length).equals(OSC52Prefix)
                    : OSC52Prefix.subarray(0, remainder.length).equals(remainder)
                const maxBuffer = isOSC52 ? MAX_OSC52_BUFFER : MAX_OSC_BUFFER
                if (remainder.length > maxBuffer) {
                    processedData.push(remainder)
                } else {
                    this.buffer = Buffer.from(remainder)
                }
                break
            }

            // Extract OSC string (between prefix and suffix)
            const fullSequence = data.subarray(prefixIndex, foundSuffix[1] + foundSuffix[0].length)
            const oscString = data.subarray(suffixSearchStart, foundSuffix[1]).toString()
            const [oscCodeString, ...oscParams] = oscString.split(';')
            const oscCode = /^\d+$/.test(oscCodeString) ? parseInt(oscCodeString, 10) : -1

            if (oscCode === 1337) {
                const paramString = oscParams.join(';')
                if (paramString.startsWith('CurrentDir=')) {
                    const reportedCWD = paramString.slice('CurrentDir='.length)
                    // Reject UNC paths (`\\host\share` / `//host/share`) so
                    // untrusted output cannot trigger Windows SMB NTLMv2 probes.
                    // Preserve leading `~`: LocalSession expands it only for
                    // non-WSL local shells.
                    if (reportedCWD && !UNC_PATH_RE.test(reportedCWD.trim())) {
                        this.cwdReported.next(reportedCWD)
                    }
                } else {
                    // Forward unrecognized OSC 1337 sequences (e.g. iTerm2 File=
                    // inline images for @xterm/addon-image) untouched.
                    processedData.push(fullSequence)
                }
            } else if (oscCode === 52) {
                // Ignore clipboard read queries (`?`) so remote apps cannot wipe
                // the clipboard; accept clipboard targets containing `c` (e.g.
                // `c`, `pc`, `cp`, or empty default used by tmux/neovim).
                const target = oscParams[0] ?? ''
                const isClipboardTarget = target === '' || /^[cps0-7]*c[cps0-7]*$/.test(target)
                if (isClipboardTarget && typeof oscParams[1] === 'string' && oscParams[1] !== '?') {
                    const content = Buffer.from(oscParams[1], 'base64')
                    this.copyRequested.next(content.toString())
                }
            } else if (oscCode === 0 || oscCode === 2) {
                // OSC 0/2 = window title. bash packages the current directory
                // into its PS1 title (`\e]0;\u@\h: \w\a`), so use it as a
                // fallback CWD source for shells that don't emit OSC 1337.
                const title = oscParams.join(';')
                const cwd = this.extractCWDFromTitle(title)
                if (cwd) {
                    this.titleCWDReported.next(cwd)
                }
                processedData.push(fullSequence)
            } else {
                processedData.push(fullSequence)
            }

            // Move past this OSC sequence
            startIndex = foundSuffix[1] + foundSuffix[0].length
        }

        // Pass through all processed data
        if (processedData.length > 0) {
            super.feedFromSession(Buffer.concat(processedData))
        }
    }

    /**
     * Extract a working directory from a shell-provided window title.
     *
     * Common formats:
     * - `user@host: /home/user`        (Ubuntu/Debian default `\u@\h: \w`)
     * - `user@host: ~/foo`             (same, but home-relative)
     * - `/home/user`                   (title set to bare `pwd`)
     * - `MINGW64:/c/Users/me`          (Git Bash)
     *
     * Anything that doesn't look like a path is rejected (e.g. window titles,
     * program names), so non-bash shells like cmd/PowerShell fall through to
     * the existing Windows CWD guessing untouched.
     */
    private extractCWDFromTitle (title: string): string|null {
        const stripped = title.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim()
        if (!stripped) {
            return null
        }
        // `user@host: path` — require the trailing segment to look like a real
        // filesystem path (not e.g. `alice@dev: vim main.ts`) and reject UNC paths.
        const hostPath = /^\s*[\w.+-]+@[\w.+-]+\s*:\s*(.+)/.exec(stripped)
        if (hostPath) {
            const candidate = hostPath[1].trim()
            if (candidate && !UNC_PATH_RE.test(candidate) && SAFE_TITLE_PATH_RE.test(candidate)) {
                return candidate
            }
            return null
        }
        // Reject UNC paths before matching leading `/`.
        if (UNC_PATH_RE.test(stripped)) {
            return null
        }
        // Bare Unix-style path (leading `/`, `~`, or `~/`).
        if (/^(?:~(?:\/|$)|\/)/.test(stripped)) {
            return stripped
        }
        // Git Bash: `MINGW64:/c/...`
        const mingw = /^\s*[\w.+-]+\s*:\s*(\/.*)/.exec(stripped)
        if (mingw && !UNC_PATH_RE.test(mingw[1])) {
            return mingw[1] || null
        }
        return null
    }

    close (): void {
        this.buffer = null
        this.cwdReported.complete()
        this.copyRequested.complete()
        this.titleCWDReported.complete()
        super.close()
    }
}
