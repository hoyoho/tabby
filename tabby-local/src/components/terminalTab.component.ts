import { Component, Injector, Inject, Optional } from '@angular/core'
import { BaseTabProcess, WIN_BUILD_CONPTY_SUPPORTED, isWindowsBuild, GetRecoveryTokenOptions, Platform } from 'tabby-core'
import { BaseTerminalTabComponent } from 'tabby-terminal'
import { LocalProfile, UACService } from '../api'
import { Session } from '../session'

/** @hidden */
@Component({
    selector: 'terminalTab',
    template: BaseTerminalTabComponent.template,
    styles: BaseTerminalTabComponent.styles,
    animations: BaseTerminalTabComponent.animations,
})
export class TerminalTabComponent extends BaseTerminalTabComponent<LocalProfile> {
    session: Session|null = null

    // eslint-disable-next-line @typescript-eslint/no-useless-constructor
    constructor (
        injector: Injector,
        @Optional() @Inject(UACService) private uac: UACService|undefined,
    ) {
        super(injector)
    }

    ngOnInit (): void {
        this.logger = this.log.create('terminalTab')

        // node-pty only has a ConPTY backend on Windows, so Home/End use the
        // ConPTY escapes there regardless of which ConPTY implementation the
        // `useBundledConPTY` setting selects (bundled DLL vs the system one).
        const isConPTY = isWindowsBuild(WIN_BUILD_CONPTY_SUPPORTED)

        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus) {
                return
            }
            switch (hotkey) {
                case 'home':
                    this.sendInput(isConPTY ? '\x1b[H' : '\x1bOH')
                    break
                case 'end':
                    this.sendInput(isConPTY ? '\x1b[F' : '\x1bOF')
                    break
            }
        })

        super.ngOnInit()
    }

    protected onFrontendReady (): void {
        this.initializeSession(this.size.columns, this.size.rows)
        super.onFrontendReady()
    }

    initializeSession (columns: number, rows: number): void {

        const session = new Session(this.injector)

        if (this.profile.options.runAsAdministrator && this.uac?.isAvailable) {
            this.profile = {
                ...this.profile,
                options: this.uac.patchSessionOptionsForUAC(this.profile.options),
            }
        }

        session.start({
            ...this.profile.options,
            width: columns,
            height: rows,
        })

        this.setSession(session)
        this.recoveryStateChangedHint.next()
    }

    async getRecoveryToken (options?: GetRecoveryTokenOptions): Promise<any> {
        // A recovery token is a best-effort snapshot: never block it on the
        // native CWD probe (up to seconds — it would stall a duplicate or a
        // cross-window drag). Use the directory the shell already reported, and
        // only pay for the accurate probe on a persistence snapshot, which
        // rebuilds the session from scratch and is not on an interactive path.
        const needsAccurateCwd = options?.accurateWorkingDirectory === true || this.hostApp.platform !== Platform.Windows
        let cwd: string|null = null
        if (this.session) {
            cwd = needsAccurateCwd
                ? await this.session.getWorkingDirectory()
                : this.session.getCachedWorkingDirectory()
        }
        // Round-trip through JSON exactly like ConnectableTerminalTab: the live
        // profile may be a ConfigProxy, and nested proxies would otherwise leak
        // their closure-based accessors into the persisted recovery token.
        const profile = JSON.parse(JSON.stringify(this.profile))
        profile.options.cwd = cwd ?? profile.options.cwd
        const preserveHiddenState = !!(options?.includeState && !this.frontendIsReady)
        profile.options.restoreFromPTYID = options?.includeState
            ? this.session?.getID() ?? (preserveHiddenState ? this.profile.options.restoreFromPTYID : undefined) ?? undefined
            : undefined
        return {
            type: 'app:local-tab',
            profile,
            savedState: preserveHiddenState
                ? this.savedState
                : options?.includeState && this.frontend?.saveState({ includeAlternate: options.includeTerminalModes }),
            // Live-session transfers only (see connectableTerminalTab).
            terminalModes: preserveHiddenState
                ? options.includeTerminalModes ? this.terminalModes : undefined
                : options?.includeTerminalModes && this.frontend?.getTerminalModeSnapshot(),
        }
    }

    async getCurrentProcess (): Promise<BaseTabProcess|null> {
        const children = await this.session?.getChildProcesses()
        if (!children?.length) {
            return null
        }
        return {
            name: children[0].command,
        }
    }

    async canClose (): Promise<boolean> {
        // Closing means closing — don't nag about still-running child processes
        // (e.g. wslhost.exe for WSL sessions).
        return true
    }

    ngOnDestroy (): void {
        super.ngOnDestroy()
        this.session?.destroy()
    }

    /**
     * Return true if the user explicitly exit the session.
     * Always return true for terminalTab as the session can only be ended by the user
     */
    protected isSessionExplicitlyTerminated (): boolean {
        return true
    }
}
