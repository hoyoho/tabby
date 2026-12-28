import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import colors from 'ansi-colors'
import { Component, Injector, HostListener, Input, TemplateRef, ViewChild } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { ProfilesService, GetRecoveryTokenOptions, RecoveryToken, SubscriptionContainer } from 'tabby-core'
import { BaseTerminalTabComponent, ConnectableTerminalTabComponent } from 'tabby-terminal'
import { SSHService } from '../services/ssh.service'
import { KeyboardInteractivePrompt, SSHSession } from '../session/ssh'
import { SSHPortForwardingModalComponent } from './sshPortForwardingModal.component'
import { SSHProfile } from '../api'
import { SSHShellSession } from '../session/shell'
import { SSHMultiplexerService } from '../services/sshMultiplexer.service'
import { SSHCallbackBridgeService } from '../services/sshCallbackBridge.service'

/** @hidden */
@Component({
    selector: 'ssh-tab',
    template: `${BaseTerminalTabComponent.template} ${require('./sshTab.component.pug')}`,
    styles: [
        ...BaseTerminalTabComponent.styles,
        require('./sshTab.component.scss'),
    ],
    animations: BaseTerminalTabComponent.animations,
})
export class SSHTabComponent extends ConnectableTerminalTabComponent<SSHProfile> {
    enableToolbar = true
    sshSession: SSHSession|null = null
    session: SSHShellSession|null = null
    sftpPanelVisible = false
    sftpPath = '/'
    activeKIPrompt: KeyboardInteractivePrompt|null = null
    /** Set when a FRESH connect failed — its auth UX was already shown, the
      * multiplex retry must not reconnect and prompt the user all over. */
    private noRetryOnFailure = false
    private transferredSessionAttached = false
    private tabDestroyed = false
    private pendingSSHSessions = new Set<SSHSession>()
    private sshSessionHandlers = new SubscriptionContainer()

    /** Set by the recovery provider when re-attaching a live connection. */
    @Input() restoreConnectionId?: string|null
    @Input() restoreChannelId?: string|null
    @Input() pendingOutput?: string

    /**
     * Rendered lazily into the base terminal's overlay slot: the slot is
     * inside `.terminal-area`, so the panel's absolute positioning can never
     * reach the toolbar below it.
     */
    @ViewChild('sftpPanelTemplate', { 'static': true }) sftpPanelTemplate?: TemplateRef<any>

    constructor (
        injector: Injector,
        public ssh: SSHService,
        private ngbModal: NgbModal,
        private profilesService: ProfilesService,
        private sshMultiplexer: SSHMultiplexerService,
        private sshCallbackBridge: SSHCallbackBridgeService,
    ) {
        super(injector)
        this.sessionChanged$.subscribe(() => {
            this.activeKIPrompt = null
        })
    }

    ngOnInit (): void {
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus) {
                return
            }
            switch (hotkey) {
                case 'home':
                    this.sendInput('\x1bOH' )
                    break
                case 'end':
                    this.sendInput('\x1bOF' )
                    break
                case 'restart-ssh-session':
                    this.reconnect()
                    break
                case 'launch-winscp':
                    if (this.sshSession) {
                        this.ssh.launchWinSCP(this.sshSession)
                    }
                    break
                case 'open-sftp':
                    this.openSFTP()
                    break
            }
        })

        super.ngOnInit()

        // Attach the panel before the first change detection. Building this
        // embedded view in a later lifecycle hook makes Angular compare its
        // first bindings against "undefined" and throw NG0100 in dev mode.
        if (this.sftpPanelTemplate && this.terminalOverlayHost) {
            this.terminalOverlayHost.createEmbeddedView(this.sftpPanelTemplate)
        }
    }

    private restoreConnection (id: string, channelId?: string): SSHSession|null {
        // All shells in this renderer must share a single refCount. Even if
        // already attached, validate the specific shell in the main process.
        const existing = this.sshCallbackBridge.findSession(id)
        if (existing && !channelId) { return existing }
        const ssh = existing ?? new SSHSession(this.injector, this.profile)
        return ssh.attach(id, channelId) ? ssh : null
    }

    override attachForTransfer (): boolean {
        // A tab that has never connected has no shell to move. It remains lazy.
        if (!this.restoreChannelId) { return true }
        const ssh = this.restoreConnectionId && this.restoreConnection(this.restoreConnectionId, this.restoreChannelId)
        if (!ssh) { return false }
        this.bindSSHSession(ssh)
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        this.sshMultiplexer?.addSession(ssh)
        this.createShellSession(ssh).attachTransferredChannel(this.restoreChannelId, this.pendingOutput)
        this.transferredSessionAttached = true
        this.restoreConnectionId = null
        this.restoreChannelId = null
        this.pendingOutput = undefined
        return true
    }

    private bindSSHSession (session: SSHSession): void {
        // Bind SSHSession-level streams on a dedicated container so that
        // createShellSession() -> setSession() -> detachSessionHandlers() does
        // not wipe them out immediately after connect.
        this.sshSessionHandlers.cancelAll()
        this.sshSessionHandlers.subscribe(session.serviceMessage$, msg => {
            msg = msg.replace(/\n/g, '\r\n      ')
            this.write(`\r${colors.black.bgWhite(' SSH ')} ${msg}\r\n`)
        })

        this.sshSessionHandlers.subscribe(session.notification$, notification => {
            if (notification.level === 'error') {
                this.notifications.error(notification.message, notification.details)
            } else if (notification.level === 'notice') {
                this.notifications.notice(notification.message)
            } else {
                this.notifications.info(notification.message, notification.details)
            }
        })

        this.sshSessionHandlers.subscribe(session.willDestroy$, () => {
            this.activeKIPrompt = null
        })

        this.sshSessionHandlers.subscribe(session.keyboardInteractivePrompt$, prompt => {
            this.activeKIPrompt = prompt
            setTimeout(() => {
                this.frontend?.scrollToBottom()
            })
        })
    }

    // eslint-disable-next-line max-statements
    async setupOneSession (
        injector: Injector,
        profile: SSHProfile,
        multiplex = true,
        restoreConnectionId?: string|null,
        visitedJumpHosts = new Set<string>(),
    ): Promise<SSHSession> {
        if (profile.id) {
            if (visitedJumpHosts.has(profile.id)) {
                throw new Error(`${profile.options.host}: circular jump host configuration detected for "${profile.name}"`)
            }
            visitedJumpHosts = new Set(visitedJumpHosts)
            visitedJumpHosts.add(profile.id)
        }
        let session: SSHSession|null = null
        let jumpSession: SSHSession|null = null
        let createdFresh = false

        if (restoreConnectionId && multiplex && profile.options.reuseSession) {
            session = this.restoreConnection(restoreConnectionId)
            if (session) {
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                void this.sshMultiplexer?.addSession(session).catch(() => undefined)
            }
        }

        if (!session) {
            session = await this.sshMultiplexer.getSession(profile)
            if (this.tabDestroyed) {
                throw new Error('Tab closed')
            }
        }

        if (!multiplex || !session || !profile.options.reuseSession) {
            session = new SSHSession(injector, profile)
            createdFresh = true
            this.pendingSSHSessions.add(session)

            if (profile.options.jumpHost) {
                const jumpConnection = (await this.profilesService.getProfiles()).find(x => x.id === profile.options.jumpHost)
                if (this.tabDestroyed) {
                    this.pendingSSHSessions.delete(session)
                    void session.destroy()
                    throw new Error('Tab closed')
                }

                if (!jumpConnection) {
                    this.pendingSSHSessions.delete(session)
                    void session.destroy()
                    throw new Error(`${profile.options.host}: jump host "${profile.options.jumpHost}" not found in your config`)
                }

                try {
                    jumpSession = await this.setupOneSession(
                        this.injector,
                        this.profilesService.getConfigProxyForProfile<SSHProfile>(jumpConnection),
                        true,
                        null,
                        visitedJumpHosts,
                    )
                } catch (e) {
                    this.pendingSSHSessions.delete(session)
                    void session.destroy()
                    throw e
                }

                jumpSession.ref()
                const jumpDestroySub = jumpSession.willDestroy$.subscribe(() => {
                    void session?.destroy()
                })
                session.willDestroy$.subscribe(() => {
                    jumpDestroySub.unsubscribe()
                    jumpSession!.unref()
                })
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (this.tabDestroyed) {
                    this.pendingSSHSessions.delete(session)
                    void session.destroy()
                    throw new Error('Tab closed')
                }
            }
        }

        session = session!
        this.bindSSHSession(session)

        if (!session.open) {
            this.write('\r\n' + colors.black.bgWhite(' SSH ') + ` Connecting to ${session.profile.name}\r\n`)

            this.startSpinner(this.translate.instant(_('Connecting')))

            try {
                await session.start({ jumpConnectionId: jumpSession?.getID() ?? null })
            } catch (e) {
                if (createdFresh) {
                    this.pendingSSHSessions.delete(session)
                    void session.destroy()
                }
                // The user just went through the whole connect/auth UX on this
                // fresh connection (prompts, cancels, failures) — mark it so
                // the outer multiplex retry does not run it all again.
                this.noRetryOnFailure = true
                throw e
            } finally {
                this.stopSpinner()
            }

            if (this.tabDestroyed) {
                if (createdFresh) {
                    this.pendingSSHSessions.delete(session)
                    void session.destroy()
                }
                throw new Error('Tab closed')
            }

            this.pendingSSHSessions.delete(session)
            void this.sshMultiplexer.addSession(session).catch(() => undefined)
        } else if (createdFresh) {
            this.pendingSSHSessions.delete(session)
        }

        return session
    }

    protected onSessionDestroyed (): void {
        if (this.frontend) {
            // Session was closed abruptly
            this.write('\r\n' + colors.black.bgWhite(' SSH ') + ` ${this.sshSession?.profile.options.host}: session closed\r\n`)
        }
        super.onSessionDestroyed()
    }

    private createShellSession (ssh: SSHSession): SSHShellSession {
        this.sshSession = ssh
        const session = new SSHShellSession(this.injector, ssh, this.profile)

        this.setSession(session)
        this.attachSessionHandler(session.serviceMessage$, msg => {
            msg = msg.replace(/\n/g, '\r\n      ')
            this.write(`\r${colors.black.bgWhite(' SSH ')} ${msg}\r\n`)
            if (this.frontendIsReady) {
                session.resize(this.size.columns, this.size.rows)
            }
        })
        return session
    }

    private async initializeSessionMaybeMultiplex (multiplex = true): Promise<void> {
        const ssh = await this.setupOneSession(this.injector, this.profile, multiplex, this.restoreConnectionId)
        if (this.tabDestroyed) {
            // Balance ownership if a fresh unreferenced connection returned
            // just as the tab closed so neither it nor its jump host leaks.
            ssh.ref()
            ssh.unref()
            return
        }
        const session = this.createShellSession(ssh)
        await session.start()
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.tabDestroyed) {
            void session.destroy()
            return
        }
        this.restoreConnectionId = null
        this.restoreChannelId = null

        this.session?.resize(this.size.columns, this.size.rows)
    }

    override async reconnect (): Promise<void> {
        this.transferredSessionAttached = false
        return super.reconnect()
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
        // Restart/reopen recovery is lazy and may fall back to a new login.
        // A live transfer has already claimed the shell before the first focus.
        if (this.restoreChannelId && !this.attachForTransfer()) {
            this.restoreChannelId = null
            this.pendingOutput = undefined
        }
        if (this.session?.open) {
            this.transferredSessionAttached = false
            this.session.resize(this.size.columns, this.size.rows)
            return
        }
        this.noRetryOnFailure = false
        try {
            await this.initializeSessionMaybeMultiplex(true)
        } catch (e) {
            this.restoreConnectionId = null
            this.restoreChannelId = null
            if (this.tabDestroyed) {
                return
            }
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.noRetryOnFailure) {
                // A fresh connection already failed with full auth UX —
                // retrying would just reconnect and prompt all over again.
                console.error('SSH session initialization failed', e)
                this.write(colors.black.bgRed(' X ') + ' ' + colors.red(e.message) + '\r\n')
                return
            }
            try {
                await this.initializeSessionMaybeMultiplex(false)
            } catch (err) {
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (this.tabDestroyed) {
                    return
                }
                console.error('SSH session initialization failed', err)
                this.write(colors.black.bgRed(' X ') + ' ' + colors.red(err.message) + '\r\n')
                return
            }
        }
    }

    async getRecoveryToken (options?: GetRecoveryTokenOptions): Promise<RecoveryToken> {
        const token = await super.getRecoveryToken(options)
        // Until first focus the frontend is blank. Forward the original screen
        // and any new output that is still waiting in the session buffer.
        if (options?.includeState && !this.frontendIsReady) {
            token.savedState = this.savedState
            if (options.includeTerminalModes) {
                token.terminalModes = this.terminalModes
                token.pendingOutput = this.session?.snapshotInitialDataBuffer().toString('latin1') ?? this.pendingOutput
            }
        }
        return {
            ...token,
            // The live connection id travels with EVERY token (not just state
            // transfers): when `reuseSession` is enabled, a duplicate/clone
            // attaches to the already-authenticated connection even after the
            // profile's auth mode was switched — no re-prompt while the old
            // connection lives. When it is gone, attach fails and the new mode
            // authenticates fresh.
            sshConnectionId: this.sshSession?.getID() ?? this.restoreConnectionId ?? null,
            shellChannelId: options?.includeState ? this.session?.getID() ?? this.restoreChannelId ?? null : null,
        }
    }

    showPortForwarding (): void {
        const modal = this.ngbModal.open(SSHPortForwardingModalComponent).componentInstance as SSHPortForwardingModalComponent
        modal.session = this.sshSession!
    }

    async canClose (): Promise<boolean> {
        if (!this.session?.open) {
            return true
        }
        if (!(this.profile.options.warnOnClose ?? this.config.store.ssh.warnOnClose)) {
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

    ngOnDestroy (): void {
        this.tabDestroyed = true
        for (const pending of this.pendingSSHSessions) {
            void pending.destroy()
        }
        this.pendingSSHSessions.clear()
        this.sshSessionHandlers.cancelAll()
        super.ngOnDestroy()
    }

    async openSFTP (): Promise<void> {
        this.sftpPath = await this.session?.getWorkingDirectory() ?? this.sftpPath
        setTimeout(() => {
            this.sftpPanelVisible = true
        }, 100)
    }

    @HostListener('click')
    onClick (): void {
        this.sftpPanelVisible = false
    }

    protected isSessionExplicitlyTerminated (): boolean {
        // A session end is signalled by a protocol-level EOF/close (shell.eof$),
        // so a stuck remote process can never reach this point. Once the session
        // has really ended, treat it as explicitly terminated so the tab closes
        // by itself — same as WSL. 'keep' / 'reconnect' end-of-session behaviours
        // are still honoured in ConnectableTerminalTabComponent.
        return true
    }
}
