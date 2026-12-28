import { StringDecoder } from 'string_decoder'
import deepClone from 'clone-deep'
import { Logger } from 'tabby-core'
import { SessionMiddleware } from '../api/middleware'

export interface LoginScript {
    expect: string
    send: string
    isRegex?: boolean
    optional?: boolean
}

export interface LoginScriptsOptions {
    scripts: LoginScript[]
}

const MAX_LOGIN_SCRIPT_BUFFER = 4096

interface CompiledLoginScript extends LoginScript {
    compiledRegex?: RegExp
}

export class LoginScriptProcessor extends SessionMiddleware {
    private remainingScripts: CompiledLoginScript[] = []
    private pendingText = ''
    private decoder = new StringDecoder('utf8')

    private escapeSeqMap = {
        a: '\x07',
        b: '\x08',
        e: '\x1b',
        f: '\x0c',
        n: '\x0a',
        r: '\x0d',
        t: '\x09',
        v: '\x0b',
    }

    constructor (
        private logger: Logger,
        options: LoginScriptsOptions,
    ) {
        super()
        const cloned: CompiledLoginScript[] = deepClone(options.scripts)
        for (const script of cloned) {
            script.send = this.unescape((script.send as string|undefined) ?? '')
            if (script.isRegex && script.expect) {
                try {
                    script.compiledRegex = new RegExp(script.expect)
                } catch (err) {
                    this.logger.warn('Invalid login script regex:', script.expect, err)
                    continue
                }
            } else if (!script.isRegex) {
                script.expect = this.unescape((script.expect as string|undefined) ?? '')
            }
            this.remainingScripts.push(script)
        }
    }

    feedFromSession (data: Buffer): void {
        if (!this.remainingScripts.length) {
            super.feedFromSession(data)
            return
        }

        this.pendingText += this.decoder.write(data)
        if (this.pendingText.length > MAX_LOGIN_SCRIPT_BUFFER) {
            this.pendingText = this.pendingText.slice(-MAX_LOGIN_SCRIPT_BUFFER)
        }

        let matched = true
        while (matched && this.remainingScripts.length) {
            matched = false
            for (let i = 0; i < this.remainingScripts.length; i++) {
                const script = this.remainingScripts[i]
                if (!script.expect) {
                    // An unconditional script reached (possibly preceded only
                    // by unmatched optional scripts): execute it without
                    // skipping it.
                    this.logger.info('Executing unconditional login script')
                    this.outputToSession.next(Buffer.from(script.send + '\n'))
                    this.remainingScripts.splice(0, i + 1)
                    this.executeUnconditionalScripts()
                    matched = true
                    break
                }
                let matchEnd = -1
                if (script.compiledRegex) {
                    const res = script.compiledRegex.exec(this.pendingText)
                    if (res) {
                        matchEnd = res.index + res[0].length
                    }
                } else {
                    const idx = this.pendingText.indexOf(script.expect)
                    if (idx !== -1) {
                        matchEnd = idx + script.expect.length
                    }
                }

                if (matchEnd !== -1) {
                    this.logger.info('Executing login script matching:', script.expect)
                    this.outputToSession.next(Buffer.from(script.send + '\n'))
                    // Drop any earlier optional scripts that were skipped plus this matched script.
                    this.remainingScripts.splice(0, i + 1)
                    this.pendingText = this.pendingText.slice(matchEnd)
                    // Run any unconditional scripts queued immediately after this match.
                    this.executeUnconditionalScripts()
                    matched = true
                    break
                }
                // Stop scanning past the first required (non-optional) script,
                // keeping leading optional scripts intact across chunk boundaries
                // until either they or a subsequent script matches.
                if (!script.optional) {
                    break
                }
            }
        }

        if (!this.remainingScripts.length) {
            this.pendingText = ''
        }

        super.feedFromSession(data)
    }

    close (): void {
        this.pendingText = ''
        this.remainingScripts = []
        super.close()
    }

    executeUnconditionalScripts (): void {
        for (const script of this.remainingScripts) {
            if (!script.expect) {
                this.logger.info('Executing unconditional login script')
                this.outputToSession.next(Buffer.from(script.send + '\n'))
                this.remainingScripts = this.remainingScripts.filter(x => x !== script)
            } else {
                break
            }
        }
    }

    unescape (line: string): string {
        return line.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|(.))/g, (_match, hex, unicode, escaped) => {
            if (hex) {
                return String.fromCharCode(parseInt(hex, 16))
            }
            if (unicode) {
                return String.fromCharCode(parseInt(unicode, 16))
            }
            return this.escapeSeqMap[escaped] || escaped
        })
    }
}
