/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import colors from 'ansi-colors'
import { Component, Input } from '@angular/core'
import { GetRecoveryTokenOptions } from 'tabby-core'
import { BaseTerminalTabComponent, ConnectableTerminalTabComponent } from 'tabby-terminal'
import { SerialSession, SerialProfile } from '../api'

/** @hidden */
@Component({
    selector: 'serial-tab',
    template: BaseTerminalTabComponent.template,
    styleUrls: ['./serialTab.component.scss', ...BaseTerminalTabComponent.styles],
    animations: BaseTerminalTabComponent.animations,
})
export class SerialTabComponent extends ConnectableTerminalTabComponent<SerialProfile> {
    enableToolbar = false
    session: SerialSession|null = null
    private transferredSessionAttached = false

    /** Set by the recovery provider when re-attaching a live serial port. */
    @Input() restorePortId?: string|null
    @Input() pendingOutput?: string

    ngOnInit () {
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus) {
                return
            }
            switch (hotkey) {
                case 'home':
                    this.sendInput('\x1b[H' )
                    break
                case 'end':
                    this.sendInput('\x1b[F' )
                    break
                case 'restart-serial-session':
                    this.reconnect()
                    break
            }
        })

        super.ngOnInit()

        setImmediate(() => {
            this.setTitle(this.profile.name)
        })
    }

    override attachForTransfer (): boolean {
        if (!this.restorePortId) {
            return true
        }
        const session = new SerialSession(this.injector, this.profile)
        if (!session.attachTransferred(this.restorePortId, this.pendingOutput)) {
            return false
        }
        this.setSession(session)
        this.transferredSessionAttached = true
        this.restorePortId = null
        this.pendingOutput = undefined
        return true
    }

    override async reconnect (isAutoReconnect = false): Promise<void> {
        this.transferredSessionAttached = false
        return super.reconnect(isAutoReconnect)
    }

    async initializeSession () {
        if (this.transferredSessionAttached) {
            this.transferredSessionAttached = false
            if (this.session?.open) {
                super.initializeSession()
                this.session.resize(this.size.columns, this.size.rows)
            }
            return
        }
        super.initializeSession()

        const session = new SerialSession(this.injector, this.profile)
        this.setSession(session)

        this.startSpinner(this.translate.instant(_('Connecting')))

        try {
            const restorePortId = this.restorePortId
            const pendingOutput = this.pendingOutput
            this.restorePortId = null
            this.pendingOutput = undefined
            await session.start(restorePortId ? {
                restoreFromPortID: restorePortId,
                pendingOutput,
            } : undefined)
            this.stopSpinner()
            if (this.isTerminating) {
                void session.destroy()
                return
            }
            session.emitServiceMessage(this.translate.instant(_('Port opened')))
        } catch (e) {
            this.stopSpinner()
            if (!this.isTerminating) {
                this.write(colors.black.bgRed(' X ') + ' ' + colors.red(e.message) + '\r\n')
            }
            return
        }
        this.session?.resize(this.size.columns, this.size.rows)
    }

    protected attachSessionHandlers () {
        this.attachSessionHandler(this.session!.serviceMessage$, msg => {
            this.write(`\r\n${colors.black.bgWhite(' Serial ')} ${msg}\r\n`)
            if (this.frontendIsReady) {
                this.session?.resize(this.size.columns, this.size.rows)
            }
        })
        super.attachSessionHandlers()
    }

    protected onSessionDestroyed (): void {
        if (this.frontend) {
            // Session was closed abruptly
            this.write('\r\n' + colors.black.bgWhite(' SERIAL ') + ` session closed\r\n`)
        }
        super.onSessionDestroyed()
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
            portId: options?.includeState ? this.session?.getID() ?? this.restorePortId ?? null : null,
        }
    }

    protected isSessionExplicitlyTerminated (): boolean {
        return super.isSessionExplicitlyTerminated() ||
        this.recentInputs.endsWith('close\r') ||
        this.recentInputs.endsWith('quit\r')
    }
}
