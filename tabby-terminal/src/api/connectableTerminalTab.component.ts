import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'

import { Injector, Component } from '@angular/core'

import { first } from 'rxjs'

import { ConnectableTerminalProfile } from './interfaces'
import { BaseTerminalTabComponent } from './baseTerminalTab.component'
import { GetRecoveryTokenOptions, ProfilesService, RecoveryToken } from 'tabby-core'


const AUTO_RECONNECT_BASE_MS = 1000
const AUTO_RECONNECT_MAX_MS = 30000
const AUTO_RECONNECT_MAX_ATTEMPTS = 10
const AUTO_RECONNECT_STABLE_MS = 5000

/**
 * A class to base your custom connectable terminal tabs on
 */
@Component({ template: '' })
export abstract class ConnectableTerminalTabComponent<P extends ConnectableTerminalProfile> extends BaseTerminalTabComponent<P> {

    protected reconnectOffered = false
    protected isDisconnectedByHand = false
    /** Prevents overlapping reconnect attempts (hotkey + keypress prompt). */
    private reconnecting = false
    private autoReconnectTimer: ReturnType<typeof setTimeout>|null = null
    private stableConnectionTimer: ReturnType<typeof setTimeout>|null = null
    private autoReconnectAttempts = 0
    // hasRestoredState is declared on BaseTerminalTabComponent and set in
    // its onFrontendReady() when a saved state was restored.

    constructor (protected injector: Injector) {
        super(injector)

        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus) {
                return
            }

            switch (hotkey) {
                case 'reconnect-tab':
                    this.reconnect()
                    this.notifications.notice(this.translate.instant('Reconnect'))
                    break
                case 'disconnect-tab':
                    this.disconnect()
                    this.notifications.notice(this.translate.instant('Disconnect'))
                    break
            }
        })
    }

    ngOnInit (): void {
        this.logger = this.log.create(`${this.profile.type}Tab`)

        super.ngOnInit()
    }

    protected onFrontendReady (): void {
        this.reconnecting = true
        this.initializeSession()
            .then(() => {
                if (this.isTerminating) {
                    const leaked = this.session
                    this.setSession(null)
                    void leaked?.destroy()
                    return
                }
                this.clearServiceMessagesOnConnect()
                if (this.session?.open) {
                    this.armStableConnectionReset()
                }
            })
            .catch(e => {
                this.logger.error('Session initialization failed', e)
                if (this.isTerminating) {
                    const leaked = this.session
                    this.setSession(null)
                    void leaked?.destroy()
                }
            })
            .finally(() => {
                this.reconnecting = false
                // A failed initial connect never emits a session destroy event,
                // so offer the keypress prompt here as well.
                if (!this.isTerminating && this.frontend && !this.session?.open) {
                    this.offerReconnection()
                }
            })
        super.onFrontendReady()
    }

    /**
    * Initialize Connectable Session.
    * Set reconnectOffered to false
    */
    async initializeSession (): Promise<void> {
        this.reconnectOffered = false
        this.isDisconnectedByHand = false
    }

    /**
    * Method called when session is destroyed. Handle the tab behavior on session end for connectable tab
    */
    protected onSessionDestroyed (): void {
        super.onSessionDestroyed()
        this.clearStableConnectionTimer()

        if (!this.isTerminating && this.frontend && this.frontendIsReady) {
            this.frontend.resetTerminalModes()
            if (!this.reconnecting) {
                if (this.profile.behaviorOnSessionEnd === 'reconnect' && !this.isDisconnectedByHand) {
                    this.scheduleAutoReconnect()
                } else if (this.profile.behaviorOnSessionEnd === 'keep' || !this.shouldTabBeDestroyedOnSessionClose()) {
                    this.offerReconnection()
                }
            }
        }
    }

    private cancelAutoReconnect (): void {
        if (this.autoReconnectTimer) {
            clearTimeout(this.autoReconnectTimer)
            this.autoReconnectTimer = null
        }
    }

    private clearStableConnectionTimer (): void {
        if (this.stableConnectionTimer) {
            clearTimeout(this.stableConnectionTimer)
            this.stableConnectionTimer = null
        }
    }

    private armStableConnectionReset (): void {
        this.clearStableConnectionTimer()
        this.stableConnectionTimer = setTimeout(() => {
            this.stableConnectionTimer = null
            if (!this.isTerminating && this.session?.open) {
                this.autoReconnectAttempts = 0
            }
        }, AUTO_RECONNECT_STABLE_MS)
    }

    private scheduleAutoReconnect (): void {
        if (this.isTerminating || this.autoReconnectTimer) {
            return
        }
        if (this.autoReconnectAttempts >= AUTO_RECONNECT_MAX_ATTEMPTS) {
            this.offerReconnection()
            return
        }
        const delay = Math.min(AUTO_RECONNECT_BASE_MS * Math.pow(2, this.autoReconnectAttempts), AUTO_RECONNECT_MAX_MS)
        this.autoReconnectAttempts++
        this.autoReconnectTimer = setTimeout(() => {
            this.autoReconnectTimer = null
            if (!this.isTerminating && !this.isDisconnectedByHand && !this.reconnecting && !this.session?.open) {
                void this.reconnect(true)
            }
        }, delay)
    }

    /**
    * Offering reconnection to the user if it hasn't been done yet.
    * Set reconnectOffered to true
    */
    offerReconnection (): void {
        if (!this.reconnectOffered && this.frontend && !this.isTerminating) {
            this.reconnectOffered = true
            this.write(this.translate.instant(_('Press any key to reconnect')) + '\r\n')
            this.input$.pipe(first()).subscribe(() => {
                if (!this.isTerminating && !this.session?.open && this.reconnectOffered) {
                    this.reconnect()
                }
            }, () => undefined)
        }
    }

    /**
     * Return true if tab should be destroyed on session closed.
     */
    protected shouldTabBeDestroyedOnSessionClose (): boolean {
        if (this.isDisconnectedByHand) {
            return false
        }
        return super.shouldTabBeDestroyedOnSessionClose()
    }

    async getRecoveryToken (options?: GetRecoveryTokenOptions): Promise<RecoveryToken> {
        return {
            type: `app:${this.profile.type}-tab`,
            // The live profile may be a ConfigProxy instance (recovered tabs
            // arrive as ConfigProxy). Persisting the instance itself leaks its
            // closure-based `__getValue`/`__setValue` members into the recovery
            // token; a later `config.save()` strips them silently, but any
            // in-memory consumer (e.g. a plugin calling `structuredClone` on
            // `getProfiles()`) blows up on them. Round-trip through JSON to
            // persist pure data only.
            profile: JSON.parse(JSON.stringify(this.profile)),
            savedState: options?.includeState && this.frontend?.saveState({ includeAlternate: options.includeTerminalModes }),
            // Only requested on live-session transfers (workspace drag); stale
            // modes must never leak into fresh sessions after a restart.
            terminalModes: options?.includeTerminalModes && this.frontend?.getTerminalModeSnapshot(),
        }
    }

    async disconnect (): Promise<void> {
        this.isDisconnectedByHand = true
        this.cancelAutoReconnect()
        this.clearStableConnectionTimer()
        this.autoReconnectAttempts = 0
        await this.session?.destroy()
    }

    override async destroy (): Promise<void> {
        this.cancelAutoReconnect()
        this.clearStableConnectionTimer()
        await super.destroy()
    }

    async reconnect (isAutoReconnect = false): Promise<void> {
        if (this.reconnecting || this.isTerminating) {
            return
        }
        this.cancelAutoReconnect()
        if (!isAutoReconnect) {
            this.autoReconnectAttempts = 0
        }
        this.reconnecting = true
        this.reconnectOffered = false
        try {
            await this.session?.destroy()
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.isTerminating) {
                return
            }
            this.frontend?.resetTerminalModes()
            this.profile = this.injector.get(ProfilesService).refreshConfigProxyForProfile(this.profile)
            try {
                await this.initializeSession()
            } catch (e) {
                this.logger.error('Reconnect failed', e)
            }
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.isTerminating) {
                const leaked = this.session
                this.setSession(null)
                await leaked?.destroy()
                return
            }
            this.clearServiceMessagesOnConnect()
            this.session?.releaseInitialDataBuffer()
            if (this.session?.open) {
                this.cancelAutoReconnect()
                this.armStableConnectionReset()
            } else if (isAutoReconnect && this.profile.behaviorOnSessionEnd === 'reconnect' && !this.isDisconnectedByHand) {
                this.scheduleAutoReconnect()
            } else {
                // A failed reconnect leaves no live session. Restore the keypress
                // prompt instead of stranding the tab on the error output.
                this.offerReconnection()
            }
        } finally {
            this.reconnecting = false
        }
    }

    private clearServiceMessagesOnConnect (): void {
        // A restored buffer is live session history, not leftover service
        // messages — clearing it would blank out the transferred scrollback.
        if (this.profile.clearServiceMessagesOnConnect && this.session?.open && !this.hasRestoredState) {
            this.frontend?.clear()
        }
    }

}
