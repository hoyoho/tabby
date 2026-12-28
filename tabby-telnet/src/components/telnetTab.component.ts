import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import colors from 'ansi-colors'
import { Component, Input } from '@angular/core'
import { GetRecoveryTokenOptions } from 'tabby-core'
import { BaseTerminalTabComponent, ConnectableTerminalTabComponent } from 'tabby-terminal'
import { TelnetProfile, TelnetProtocolState, TelnetSession } from '../session'


/** @hidden */
@Component({
    selector: 'telnet-tab',
    template: BaseTerminalTabComponent.template,
    styleUrls: ['./telnetTab.component.scss', ...BaseTerminalTabComponent.styles],
    animations: BaseTerminalTabComponent.animations,
})
export class TelnetTabComponent extends ConnectableTerminalTabComponent<TelnetProfile> {
    session: TelnetSession|null = null
    private transferredSessionAttached = false

    /** Set by the recovery provider when re-attaching a live telnet connection. */
    @Input() restoreSocketId?: string|null
    @Input() pendingOutput?: string
    @Input() telnetState?: TelnetProtocolState

    ngOnInit (): void {
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (this.hasFocus && hotkey === 'restart-telnet-session') {
                this.reconnect()
            }
        })

        super.ngOnInit()
    }

    protected onSessionDestroyed (): void {
        if (this.frontend) {
            // Session was closed abruptly
            this.write('\r\n' + colors.black.bgWhite(' TELNET ') + ` ${this.session?.profile.options.host}: session closed\r\n`)
        }
        super.onSessionDestroyed()
    }

    override attachForTransfer (): boolean {
        if (!this.restoreSocketId) {
            return true
        }
        const session = new TelnetSession(this.injector, this.profile)
        if (!session.attachTransferred(this.restoreSocketId, this.pendingOutput, this.telnetState)) {
            return false
        }
        this.setSession(session)
        this.attachSessionHandler(session.serviceMessage$, msg => {
            this.write(`\r${colors.black.bgWhite(' Telnet ')} ${msg}\r\n`)
            if (this.frontendIsReady) {
                session.resize(this.size.columns, this.size.rows)
            }
        })
        this.transferredSessionAttached = true
        this.restoreSocketId = null
        this.pendingOutput = undefined
        this.telnetState = undefined
        return true
    }

    override async reconnect (isAutoReconnect = false): Promise<void> {
        this.transferredSessionAttached = false
        return super.reconnect(isAutoReconnect)
    }

    async initializeSession (): Promise<void> {
        if (this.transferredSessionAttached) {
            this.transferredSessionAttached = false
            if (this.session?.open) {
                await super.initializeSession()
                this.session.resize(this.size.columns, this.size.rows)
            }
            return
        }
        await super.initializeSession()

        const session = new TelnetSession(this.injector, this.profile)
        this.setSession(session)

        try {
            this.startSpinner(this.translate.instant(_('Connecting')))

            this.attachSessionHandler(session.serviceMessage$, msg => {
                this.write(`\r${colors.black.bgWhite(' Telnet ')} ${msg}\r\n`)
                session.resize(this.size.columns, this.size.rows)
            })

            try {
                const restoreSocketId = this.restoreSocketId
                const pendingOutput = this.pendingOutput
                const telnetState = this.telnetState
                this.restoreSocketId = null
                this.pendingOutput = undefined
                this.telnetState = undefined
                await session.start(restoreSocketId ? {
                    restoreFromSocketID: restoreSocketId,
                    pendingOutput,
                    telnetState,
                } : undefined)
                this.stopSpinner()
                if (this.isTerminating) {
                    void session.destroy()
                    return
                }
            } catch (e) {
                this.stopSpinner()
                if (!this.isTerminating) {
                    this.write(colors.black.bgRed(' X ') + ' ' + colors.red(e.message) + '\r\n')
                }
                return
            }
        } catch (e) {
            this.write(colors.black.bgRed(' X ') + ' ' + colors.red(e.message) + '\r\n')
        }
    }

    override async getRecoveryToken (options?: GetRecoveryTokenOptions): Promise<any> {
        const token = await super.getRecoveryToken(options)
        if (options?.includeState && !this.frontendIsReady) {
            token.savedState = this.savedState
            if (options.includeTerminalModes) {
                token.terminalModes = this.terminalModes
                token.pendingOutput = this.session?.snapshotInitialDataBuffer().toString('latin1') ?? this.pendingOutput
            }
        }
        return {
            ...token,
            socketId: options?.includeState ? this.session?.getID() ?? this.restoreSocketId ?? null : null,
            telnetState: options?.includeState ? this.session?.getTelnetState() ?? this.telnetState : undefined,
        }
    }

    async canClose (): Promise<boolean> {
        if (!this.session?.open) {
            return true
        }
        return (await this.platform.showMessageBox(
            {
                type: 'warning',
                message: this.translate.instant(_('Disconnect from {host}?'), this.profile.options),
                buttons: [
                    this.translate.instant(_('Disconnect')),
                    this.translate.instant(_('Do not close')),
                ],
                defaultId: 0,
                cancelId: 1,
            },
        )).response === 0
    }

    protected isSessionExplicitlyTerminated (): boolean {
        return super.isSessionExplicitlyTerminated() ||
        this.recentInputs.endsWith('close\r') ||
        this.recentInputs.endsWith('quit\r')
    }

}
