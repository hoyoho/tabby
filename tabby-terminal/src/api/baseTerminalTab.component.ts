import { Observable, Subject, first, debounce, debounceTime, interval } from 'rxjs'
import { NgZone, OnInit, OnDestroy, Injector, ViewChild, ViewContainerRef, HostBinding, HostListener, Input, ElementRef, InjectFlags, Component } from '@angular/core'
import { trigger, transition, style, animate, AnimationTriggerMetadata } from '@angular/animations'
import { AppService, ConfigService, SessionTab, WorkspaceComponent, HostAppService, HotkeysService, NotificationsService, Platform, LogService, Logger, SubscriptionContainer, MenuItemOptions, PlatformService, HostWindowService, TranslateService, ThemesService, FullyDefined, ActionRegistry, ActionSurface, actionsToMenuItems } from 'tabby-core'

import { BaseSession } from '../session'

import { Frontend } from '../frontends/frontend'
import { XTermFrontend, XTermWebGLFrontend } from '../frontends/xtermFrontend'
import { shouldArmClearSuppression } from '../frontends/clearSuppression'
import { shouldUseWebGL } from '../frontends/webglSupport'
import { ResizeEvent, BaseTerminalProfile } from './interfaces'
import { TerminalDecorator } from './decorator'
import { TerminalSpinner } from './terminalSpinner'
import { normalizePastedText, trimPastedText } from './paste'
import { SearchPanelComponent } from '../components/searchPanel.component'
import { getTerminalBackgroundColor } from '../helpers'


const INACTIVE_TAB_UNLOAD_DELAY = 1000 * 30
const OSC_FOCUS_IN = Buffer.from('\x1b[I')
const OSC_FOCUS_OUT = Buffer.from('\x1b[O')

/**
 * A class to base your custom terminal tabs on
 */
@Component({ template: '' })
export class BaseTerminalTabComponent<P extends BaseTerminalProfile> extends SessionTab implements OnInit, OnDestroy {
    static template: string = require('../components/baseTerminalTab.component.pug')
    static styles: string[] = [require('../components/baseTerminalTab.component.scss')]
    static animations: AnimationTriggerMetadata[] = [
        trigger('toolbarSlide', [
            transition(':enter', [
                style({
                    transform: 'translateY(-25%)',
                    opacity: '0',
                }),
                animate('100ms ease-out', style({
                    transform: 'translateY(0%)',
                    opacity: '1',
                })),
            ]),
            transition(':leave', [
                animate('100ms ease-out', style({
                    transform: 'translateY(-25%)',
                    opacity: '0',
                })),
            ]),
        ]),
        trigger('panelSlide', [
            transition(':enter', [
                style({
                    transform: 'translateY(25%)',
                    opacity: '0',
                }),
                animate('100ms ease-out', style({
                    transform: 'translateY(0%)',
                    opacity: '1',
                })),
            ]),
            transition(':leave', [
                animate('100ms ease-out', style({
                    transform: 'translateY(25%)',
                    opacity: '0',
                })),
            ]),
        ]),
    ]

    session: BaseSession|null = null
    override get transferIdentity (): object { return this.session ?? this }
    savedState?: any
    /** Mode snapshot from a live-session transfer (see Frontend.getTerminalModeSnapshot). */
    terminalModes?: any
    /** Set when a saved terminal state was restored into this tab (drag/recovery). */
    protected hasRestoredState = false

    @Input() zoom = 0

    @Input() showSearchPanel = false

    /** @hidden */
    @ViewChild('content') content

    /**
     * Overlay slot inside the terminal area (above `.content`, below the
     * toolbar). Derived tabs can mount panels here and their absolute
     * positioning will naturally stop above `terminal-toolbar`.
     */
    @ViewChild('terminalOverlayHost', { read: ViewContainerRef, 'static': true }) terminalOverlayHost?: ViewContainerRef

    /** @hidden */
    @HostBinding('style.background-color') backgroundColor: string|null = null

    frontend?: Frontend

    /** @hidden */
    frontendIsReady = false

    /** @hidden */
    @HostBinding('class.toolbar-revealed') revealToolbar = false

    /** @hidden */
    @HostBinding('class.toolbar-enabled') enableToolbar = false

    /** @hidden */
    @HostBinding('class.toolbar-pinned') pinToolbar = (window.localStorage.pinTerminalToolbar ?? 'false') === 'true'

    /** @hidden */
    toolbarEnabled = (window.localStorage.terminalToolbarEnabled ?? 'true') === 'true'

    /** @hidden */
    private toolbarRevealTimeout?: any

    /** @hidden */
    showToolbar (): void {
        this.revealToolbar = true
        this.clearToolbarRevealTimeout()
    }

    /** @hidden */
    @HostListener('mousemove', ['$event']) onToolbarZoneMove ($event: MouseEvent): void {
        const rect = this.element.nativeElement.getBoundingClientRect()
        if (rect.bottom - $event.clientY < 60) {
            this.showToolbar()
        } else {
            this.hideToolbar()
        }
    }

    /** @hidden */
    @HostListener('mouseleave') hideToolbar (): void {
        if (this.pinToolbar) { return }
        this.clearToolbarRevealTimeout()
        this.toolbarRevealTimeout = setTimeout(() => {
            this.revealToolbar = false
            this.toolbarRevealTimeout = undefined
        }, 700)
    }

    /** @hidden */
    togglePinToolbar (): void {
        this.pinToolbar = !this.pinToolbar
        window.localStorage.pinTerminalToolbar = this.pinToolbar
        if (this.pinToolbar) {
            this.revealToolbar = true
            this.clearToolbarRevealTimeout()
        }
    }

    /** @hidden */
    toggleToolbarEnabled (): void {
        this.toolbarEnabled = !this.toolbarEnabled
        window.localStorage.terminalToolbarEnabled = String(this.toolbarEnabled)
        if (this.toolbarEnabled) {
            this.revealToolbar = true
            this.clearToolbarRevealTimeout()
        } else {
            this.revealToolbar = false
        }
    }

    /** @hidden */
    private clearToolbarRevealTimeout (): void {
        if (this.toolbarRevealTimeout) {
            clearTimeout(this.toolbarRevealTimeout)
            this.toolbarRevealTimeout = undefined
        }
    }

    frontendReady = new Subject<void>()
    size: ResizeEvent

    profile: FullyDefined<P>

    /**
     * Enables normal passthrough from session output to terminal input
     */
    enablePassthrough = true

    alternateScreenActive = false

    @ViewChild(SearchPanelComponent, { 'static': false }) searchPanel?: SearchPanelComponent

    // Deps start
    config: ConfigService
    element: ElementRef
    protected zone: NgZone
    protected app: AppService
    protected hostApp: HostAppService
    protected hotkeys: HotkeysService
    protected platform: PlatformService
    protected notifications: NotificationsService
    protected log: LogService
    protected decorators: TerminalDecorator[] = []
    protected hostWindow: HostWindowService
    protected translate: TranslateService
    protected themes: ThemesService
    protected actions: ActionRegistry
    // Deps end

    protected logger: Logger
    protected output = new Subject<string>()
    protected binaryOutput = new Subject<Buffer>()
    protected sessionChanged = new Subject<BaseSession|null>()
    protected recentInputs = ''
    private bellPlayer: HTMLAudioElement
    private termContainerSubscriptions = new SubscriptionContainer()
    private sessionHandlers = new SubscriptionContainer()
    private attachedDecorators: TerminalDecorator[] = []
    private spinner = new TerminalSpinner({
        canWrite: () => !!this.frontend,
        write: x => this.writeRaw(x),
        runOutsideAngular: work => this.zone.runOutsideAngular(work),
    })

    private frontendWriteLock = Promise.resolve()
    private osc52PromptOpen = false

    get input$ (): Observable<Buffer> {
        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }
        return this.frontend.input$
    }

    get output$ (): Observable<string> { return this.output }
    get binaryOutput$ (): Observable<Buffer> { return this.binaryOutput }

    get resize$ (): Observable<ResizeEvent> {
        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }
        return this.frontend.resize$
    }

    get alternateScreenActive$ (): Observable<boolean> {
        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }
        return this.frontend.alternateScreenActive$
    }

    get frontendReady$ (): Observable<void> { return this.frontendReady }

    get sessionChanged$ (): Observable<BaseSession|null> { return this.sessionChanged }

    constructor (protected injector: Injector) {
        super(injector)

        this.config = injector.get(ConfigService)
        this.element = injector.get(ElementRef)
        this.zone = injector.get(NgZone)
        this.app = injector.get(AppService)
        this.hostApp = injector.get(HostAppService)
        this.hotkeys = injector.get(HotkeysService)
        this.platform = injector.get(PlatformService)
        this.notifications = injector.get(NotificationsService)
        this.log = injector.get(LogService)
        this.decorators = injector.get<any>(TerminalDecorator, null, InjectFlags.Optional) as TerminalDecorator[]
        this.hostWindow = injector.get(HostWindowService)
        this.actions = injector.get(ActionRegistry)
        this.translate = injector.get(TranslateService)
        this.themes = injector.get(ThemesService)

        this.logger = this.log.create('baseTerminalTab')
        this.setTitle(this.translate.instant('Terminal'))

        this.subscribeUntilDestroyed(this.hotkeys.unfilteredHotkey$, async hotkey => {
            if (!this.hasFocus) {
                return
            }
            if (hotkey === 'search') {
                this.openSearch()
            }
        })

        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, async hotkey => {
            if (!this.hasFocus) {
                return
            }
            switch (hotkey) {
                case 'ctrl-c':
                    if (this.frontend?.getSelection()) {
                        this.frontend.copySelection()
                        this.frontend.clearSelection()
                        this.notifications.notice(this.translate.instant('Copied'))
                    } else {
                        this.sendInput('\x03')
                    }
                    break
                case 'copy':
                    this.frontend?.copySelection()
                    this.frontend?.clearSelection()
                    this.notifications.notice(this.translate.instant('Copied'))
                    break
                case 'paste':
                    this.paste()
                    break
                case 'select-all':
                    this.frontend?.selectAll()
                    break
                case 'switch-meta-option': {
                    const altIsMeta = !this.config.store.terminal.altIsMeta
                    this.config.store.terminal.altIsMeta = altIsMeta
                    this.config.save()
                    // no config.changed$ listener here - re-apply to this tab now, others on focus
                    this.configure()
                    this.notifications.notice(this.translate.instant(
                        altIsMeta ? 'Option key now sends Meta' : 'Option key now sends its normal character',
                    ))
                    break
                }
                case 'clear':
                    {
                        const tabProfile = this.profile
                        const shellType: string = tabProfile.options?.shellType ?? ''
                        const shellArgs: string[] = tabProfile.options?.args ?? []
                        if (this.hostApp.platform === Platform.Windows && (shellType === 'powershell' || shellArgs.some(arg => arg.includes('clink')))) {
                            // Windows PowerShell and cmd(Clink): send Ctrl+L to the PTY (natively clears)
                            if (this.frontend instanceof XTermFrontend) {
                                this.frontend.disarmClearSuppression()
                            }
                            this.sendInput('\x0c')
                        } else {
                            // Windows cmd(stock) and macOS/Linux: clear the xterm buffer only
                            this.frontend?.clear()
                        }
                    }
                    break
                case 'zoom-in':
                    this.zoomIn()
                    break
                case 'zoom-out':
                    this.zoomOut()
                    break
                case 'reset-zoom':
                    this.resetZoom()
                    break
                case 'previous-word':
                    this.sendInput({
                        [Platform.Windows]: '\x1b[1;5D',
                        [Platform.macOS]: '\x1bb',
                        [Platform.Linux]: '\x1bb',
                    }[this.hostApp.platform])
                    break
                case 'next-word':
                    this.sendInput({
                        [Platform.Windows]: '\x1b[1;5C',
                        [Platform.macOS]: '\x1bf',
                        [Platform.Linux]: '\x1bf',
                    }[this.hostApp.platform])
                    break
                case 'delete-line':
                    this.sendInput('\x1bw')
                    break
                case 'delete-previous-word':
                    this.sendInput('\u0017')
                    break
                case 'delete-next-word':
                    this.sendInput({
                        [Platform.Windows]: '\x1bd\x1b[3;5~',
                        [Platform.macOS]: '\x1bd',
                        [Platform.Linux]: '\x1bd',
                    }[this.hostApp.platform])
                    break
                case 'insert-new-line':
                    this.sendInput('\x1b\r')
                    break
                case 'copy-current-path':
                    this.copyCurrentPath()
                    break
                case 'scroll-to-top':
                    this.frontend?.scrollToTop()
                    break
                case 'scroll-page-up':
                    this.frontend?.scrollPages(-1)
                    break
                case 'scroll-up':
                    this.frontend?.scrollLines(-1)
                    break
                case 'scroll-down':
                    this.frontend?.scrollLines(1)
                    break
                case 'scroll-page-down':
                    this.frontend?.scrollPages(1)
                    break
                case 'scroll-to-bottom':
                    this.frontend?.scrollToBottom()
                    break
            }
        })

        this.bellPlayer = document.createElement('audio')
        this.bellPlayer.src = require('../bell.ogg')
        this.bellPlayer.load()
    }

    /** @hidden */
    ngOnInit (): void {
        this.focused$.subscribe(() => {
            this.configure()
            this.frontend?.focus()
        })

        // The app theme is re-applied (and with it `appearance.vibrancy`, the
        // vibrancy tint and any background plugin's styles) on every config
        // change. The terminal's xterm theme is set from JS, so it must be
        // pushed again or the surface keeps a stale background after a
        // vibrancy/background toggle. `ThemesService.themeChanged$` is emitted
        // on OS theme changes too, so it supersedes `platform.themeChanged$`.
        this.subscribeUntilDestroyed(this.themes.themeChanged$, () => {
            this.configure()
        })

        const cls: new (..._) => Frontend = shouldUseWebGL(
            this.config.store.terminal.frontend,
            this.config.store.hacks.disableGPU,
        ) ? XTermWebGLFrontend : XTermFrontend
        this.frontend = new cls(this.injector)

        this.frontendReady$.pipe(first()).subscribe(() => {
            this.onFrontendReady()
        }, () => undefined)

        this.frontend.resize$.pipe(first()).subscribe(async ({ columns, rows }) => {
            this.size = { columns, rows }
            this.frontendReady.next()
            this.frontendReady.complete()

            this.config.enabledServices(this.decorators).forEach(decorator => {
                try {
                    decorator.attach(this)
                    this.attachedDecorators.push(decorator)
                } catch (e) {
                    this.logger.warn('Decorator attach() throws', e)
                }
            })

            this.delayedResizeTimer = setTimeout(() => {
                this.delayedResizeTimer = null
                // `size` is declared non-optional but is only populated by the
                // first resize event; guard for a frontend that never reported.
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (!this.isTerminating && this.size) {
                    this.session?.resize(this.size.columns, this.size.rows)
                }
            }, 1000)

            this.session?.releaseInitialDataBuffer()
            this.sessionChanged$.subscribe(() => {
                this.session?.releaseInitialDataBuffer()
            })
        }, () => undefined)

        this.alternateScreenActive$.subscribe(x => {
            this.alternateScreenActive = x
        })

        setImmediate(async () => {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.isTerminating || !this.content?.nativeElement) {
                return
            }
            if (this.hasFocus) {
                await this.frontend?.attach(this.content.nativeElement, this.profile)
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (!this.isTerminating) {
                    this.frontend?.configure(this.profile)
                }
            } else {
                this.focused$.pipe(first()).subscribe(async () => {
                    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                    if (this.isTerminating || !this.content?.nativeElement) {
                        return
                    }
                    await this.frontend?.attach(this.content.nativeElement, this.profile)
                    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                    if (!this.isTerminating) {
                        this.frontend?.configure(this.profile)
                    }
                }, () => undefined)
            }
        })

        this.attachTermContainerHandlers()

        this.configure()

        setTimeout(() => {
            this.binaryOutput$.subscribe(() => {
                this.displayActivity()
            })
        }, 1000)

        this.frontend.bell$.subscribe(() => {
            if (this.config.store.terminal.bell === 'visual') {
                this.frontend?.visualBell()
            }
            if (this.config.store.terminal.bell === 'audible') {
                this.bellPlayer.play()
            }
            if (this.config.store.terminal.bellFlashFrame) {
                this.hostWindow.flashFrame()
            }
            if (!this.hasFocus) {
                this.displayActivity()
            }
        })

        this.frontend.focus()

        this.visibility$
            .pipe(debounce(visibility => interval(visibility ? 0 : INACTIVE_TAB_UNLOAD_DELAY)))
            .subscribe(visibility => {
                if (visibility && this.frontend instanceof XTermFrontend) {
                    this.frontend.reactivate()
                }
            })
    }

    protected onFrontendReady (): void {
        this.frontendIsReady = true
        if (this.savedState || this.terminalModes) {
            this.frontend!.restoreState(this.savedState, this.terminalModes)
            if (this.savedState) {
                // Mark before any async session continuation (e.g. the
                // clear-on-connect path) gets a chance to wipe the scrollback.
                this.hasRestoredState = true
                // Swallow the ConPTY initial clear so it cannot wipe the
                // freshly restored scrollback. Only a *newly started* Windows
                // local session sends that clear: other restored sessions
                // (SSH/telnet/serial, or a live local PTY moved between
                // windows) would leave the flag armed and lose their first
                // user-issued `clear` instead. See clearSuppression.ts.
                if (this.frontend instanceof XTermFrontend
                    && shouldArmClearSuppression(
                        this.hostApp.platform === Platform.Windows,
                        this.profile.type,
                        !!this.terminalModes,
                    )
                ) {
                    this.frontend.armClearSuppression()
                }
            }
            if (this.terminalModes) {
                // When the alternate screen content was replayed, the screen
                // already matches the app's last frame — a repaint nudge (two
                // clustered SIGWINCHes) would only race the app's async frame
                // writes over a laggy link and tear its diff baseline. Nudge
                // only when the alt screen is blank (legacy snapshot path) and
                // the app must repaint from scratch.
                const altRestored = !!(this.terminalModes.altScreen
                    && this.savedState
                    && typeof this.savedState === 'object'
                    && this.savedState.alternate)
                if (!altRestored) {
                    this.nudgeSessionRepaint()
                }
            }
        }

        this.input$.subscribe(data => {
            this.recentInputs += data
            this.recentInputs = this.recentInputs.substring(this.recentInputs.length - 32)
        })
    }

    /**
     * Workspace-drag transfers attach a fresh frontend to a live session that
     * kept streaming into the now-dropped screen. After mode/content replay
     * the remote TUI still believes its last frame is on screen, so force two
     * real PTY resizes: the resulting SIGWINCH makes it repaint from scratch
     * (needed e.g. because the alternate screen content is not replayed).
     */
    private nudgeSessionRepaint (): void {
        const nudge = () => {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.isTerminating || !this.session || !this.size) {
                return
            }
            const { columns, rows } = this.size
            if (rows <= 1) {
                return
            }
            this.session.resize(columns, rows - 1)
            // Gap must comfortably exceed the link RTT: the two PTY resizes
            // make the remote TUI reflow twice, and clustered SIGWINCHes can
            // interleave its async frame writes (screen tearing).
            setTimeout(() => {
                if (!this.isTerminating) {
                    this.session?.resize(columns, rows)
                }
            }, 300)
        }
        if (this.session) {
            nudge()
        } else {
            this.sessionChanged$.pipe(first()).subscribe(() => nudge())
        }
    }

    async buildContextMenu (): Promise<MenuItemOptions[]> {
        // Unified registry path (R3), mirroring the tab-header & pane-tab
        // menus: one separator between adjacent provider sections. `tabHeader`
        // stays false — the in-terminal right-click historically rendered the
        // non-tabHeader provider contributions only.
        const actions = await this.actions.getAsync(ActionSurface.TabContext, { tab: this, tabHeader: false })
        return actionsToMenuItems(actions, { tab: this })
    }

    /**
     * Opens the in-terminal search panel, pre-filling the query with the
     * current selection (if any) and focusing the input.
     */
    openSearch (): void {
        this.showSearchPanel = true
        setImmediate(() => {
            const input = this.element.nativeElement.querySelector('.search-input') as HTMLInputElement | null
            const selectedText = (this.frontend?.getSelection() ?? '').trim()
            if (input && selectedText.length) {
                input.value = selectedText
                // Programmatic assignment does not fire Angular's ngModel, so
                // dispatch an `input` event to let the binding update `query`
                // and trigger the debounced search — otherwise the result
                // counter and navigation buttons stay hidden.
                input.dispatchEvent(new Event('input'))
            }
            input?.focus()
            input?.select()
        })
    }

    /**
     * Feeds input into the active session
     */
    sendInput (data: string|Buffer): void {
        if (!(data instanceof Buffer)) {
            data = Buffer.from(data, 'utf-8')
        }
        this.session?.feedFromTerminal(data)
        this.forwardBroadcastInput(data)
        if (this.config.store.terminal.scrollOnInput && !data.equals(OSC_FOCUS_IN) && !data.equals(OSC_FOCUS_OUT)) {
            this.frontend?.scrollToBottom()
        }
    }

    /**
     * Broadcast (focus-all) support: while the host workspace is in
     * focus-all mode, keystrokes/paste arriving at any pane's foreground
     * terminal are replicated to the foreground session of every other pane of
     * the same workspace. The recipient set is resolved at input time, so a
     * pane that switched to another session starts receiving the broadcast
     * immediately.
     */
    private receivingBroadcast = false
    private forwardBroadcastInput (data: Buffer): void {
        // A copy being delivered to this terminal by another pane's broadcast
        // must not be re-broadcast; this is the loop guard (independent of
        // which tab the workspace considers focused, so paste into a pane that
        // was never left-clicked — e.g. a fresh session via middle-click —
        // still broadcasts, since the middle button does not fire `click`).
        if (this.receivingBroadcast) {
            return
        }
        // Focus-reporting escapes belong only to the pane that actually gained
        // or lost focus; broadcasting them would inject raw CSI I/O into peers
        // that never enabled DECSET 1004.
        if (data.equals(OSC_FOCUS_IN) || data.equals(OSC_FOCUS_OUT)) {
            return
        }
        if (!(this.parent instanceof WorkspaceComponent)) {
            return
        }
        if (!this.parent.focusAllMode) {
            return
        }
        for (const tab of this.parent.getForegroundTabs()) {
            if (tab !== this && tab instanceof BaseTerminalTabComponent) {
                tab.receivingBroadcast = true
                try {
                    tab.sendInput(data)
                } finally {
                    tab.receivingBroadcast = false
                }
            }
        }
    }

    /**
     * Broadcast (focus-all) support: marks this terminal as a broadcast
     * participant (blinking cursor without real DOM focus) or clears the mark.
     */
    setBroadcastFocus (enabled: boolean): void {
        this.frontend?.setForcedFocus(enabled)
    }

    /**
     * Feeds input into the terminal frontend
     */
    async write (data: string): Promise<void> {
        if (!this.frontend) {
            await this.frontendReady$.toPromise().catch(() => undefined)
        }
        this.frontendWriteLock = this.frontendWriteLock
            .then(() => this.withSpinnerPaused(() => this.writeRaw(data)))
            .catch(() => undefined)
        await this.frontendWriteLock
    }

    protected async writeRaw (data: string): Promise<void> {
        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }

        if (this.config.store.terminal.detectProgress) {
            const percentageMatch = /(^|[^\d])(\d+(\.\d+)?)%([^\d]|$)/.exec(data)
            if (!this.alternateScreenActive && percentageMatch) {
                const percentage = percentageMatch[3] ? parseFloat(percentageMatch[2]) : parseInt(percentageMatch[2])
                if (percentage > 0 && percentage <= 100) {
                    this.setProgress(percentage)
                }
            } else {
                this.setProgress(null)
            }
        }

        await this.frontend.write(data)
    }

    async paste (): Promise<void> {
        let data = normalizePastedText(this.platform.readClipboard(), {
            windows: this.hostApp.platform === Platform.Windows,
            replaceNewlinesWithSpaces: this.config.store.terminal.replaceNewlinesWithSpacesOnPaste,
            trimWhitespaceOnPaste: this.config.store.terminal.trimWhitespaceOnPaste,
        })

        if (!this.alternateScreenActive) {
            if ((data.includes('\r') || data.includes('\n')) && this.config.store.terminal.warnOnMultilinePaste) {
                const buttons = [
                    this.translate.instant('Paste'),
                    this.translate.instant('Cancel'),
                ]
                const result = (await this.platform.showMessageBox(
                    {
                        type: 'warning',
                        detail: data.slice(0, 1000),
                        message: this.translate.instant('Paste multiple lines?'),
                        buttons,
                        defaultId: 0,
                        cancelId: 1,
                    },
                )).response
                if (result === 1) {
                    return
                }
            } else {
                if (this.config.store.terminal.trimWhitespaceOnPaste) {
                    data = trimPastedText(data)
                }
            }
        }

        if (this.config.store.terminal.bracketedPaste && this.frontend?.supportsBracketedPaste()) {
            // Iteratively strip bracketed-paste end/start markers (including
            // leading-zero CSI variants like `\x1b[0201~`) so nested sequences
            // cannot recombine into a fresh escape sequence after a single pass.
            const pasteMarkerRe = /(?:\x1b\[|\x9b)0*20[01]~/g
            while (pasteMarkerRe.test(data)) {
                data = data.replace(pasteMarkerRe, '')
                pasteMarkerRe.lastIndex = 0
            }
            data = `\x1b[200~${data}\x1b[201~`
        }
        if (this.frontend instanceof XTermFrontend) {
            this.frontend.disarmClearSuppression()
        }
        this.sendInput(data)
    }

    /**
     * Applies the user settings to the terminal
     */
    configure (): void {
        this.frontend?.configure(this.profile)

        this.backgroundColor = getTerminalBackgroundColor(this.config, this.themes, this.profile.terminalColorScheme)
    }

    zoomIn (): void {
        this.zoom++
        this.frontend?.setZoom(this.zoom)
    }

    zoomOut (): void {
        this.zoom--
        this.frontend?.setZoom(this.zoom)
    }

    resetZoom (): void {
        this.zoom = 0
        this.frontend?.setZoom(this.zoom)
    }

    async copyCurrentPath (): Promise<void> {
        let cwd: string|null = null
        if (this.session?.supportsWorkingDirectory()) {
            cwd = await this.session.getWorkingDirectory()
        }
        if (cwd) {
            this.platform.setClipboard({ text: cwd })
            this.notifications.notice(this.translate.instant('Copied'))
        } else {
            this.notifications.error(this.translate.instant('Shell does not support current path detection'))
        }
    }

    /** @hidden */
    ngOnDestroy (): void {
        super.ngOnDestroy()
        this.stopSpinner()
    }

    /**
     * Set as soon as [[destroy]] begins. Gates every resize/write path that
     * touches the session so the teardown storm can't race the ConPTY teardown
     * (which on Windows waits up to ~2s for the shell to exit before killing).
     */
    protected isTerminating = false
    private delayedResizeTimer: ReturnType<typeof setTimeout>|null = null

    async destroy (): Promise<void> {
        if (this.isTerminating) {
            return
        }
        this.isTerminating = true
        this.clearToolbarRevealTimeout()

        // Cut every resize/write feed reaching the session FIRST, before the
        // ConPTY graceful-exit window starts: the pane-detach layout storm and
        // the pending 1s delayed resize would otherwise hit a half-exited pty.
        if (this.delayedResizeTimer) {
            clearTimeout(this.delayedResizeTimer)
            this.delayedResizeTimer = null
        }
        const session = this.session
        this.detachTermContainerHandlers()
        this.setSession(null)

        // Detach every decorator that was attached (even if disabled later in
        // settings) BEFORE destroying the frontend so decorators can cleanly
        // release frontend-bound addons/listeners.
        for (const decorator of this.attachedDecorators) {
            try {
                decorator.detach(this)
            } catch (e) {
                this.logger.warn('Decorator detach() throws', e)
            }
        }
        this.attachedDecorators = []

        if (this.frontend && this.content?.nativeElement) {
            this.frontend.detach(this.content.nativeElement)
        }
        this.frontend?.destroy()
        this.frontend = undefined
        // A rejected transfer can discard this tab before its first view pass.
        this.content?.nativeElement.remove()
        this.output.complete()
        this.binaryOutput.complete()
        this.frontendReady.complete()
        this.sessionChanged.complete()

        super.destroy()
        if (session) {
            await session.destroy()
        }
    }

    protected detachTermContainerHandlers (): void {
        this.termContainerSubscriptions.cancelAll()
    }

    private rightMouseDownTime = 0

    protected async handleRightMouseDown (event: MouseEvent): Promise<void> {
        event.preventDefault()
        event.stopPropagation()
        this.rightMouseDownTime = Date.now()
        if (this.config.store.terminal.rightClick === 'menu') {
            this.platform.popupContextMenu(await this.buildContextMenu(), event)
        }
    }

    protected async handleRightMouseUp (event: MouseEvent): Promise<void> {
        event.preventDefault()
        event.stopPropagation()
        if (this.config.store.terminal.rightClick === 'paste'
            || this.config.store.terminal.rightClick === 'clipboard') {
            const duration = Date.now() - this.rightMouseDownTime
            if (duration < 250) {
                if (this.config.store.terminal.rightClick === 'paste') {
                    this.paste()
                } else if (this.config.store.terminal.rightClick === 'clipboard') {
                    if (this.frontend?.getSelection()) {
                        this.frontend.copySelection()
                        this.frontend.clearSelection()
                    } else {
                        this.paste()
                    }
                }
            } else {
                this.platform.popupContextMenu(await this.buildContextMenu(), event)
            }
        }
    }

    protected attachTermContainerHandlers (): void {
        this.detachTermContainerHandlers()

        if (!this.frontend) {
            throw new Error('Frontend not ready')
        }

        const maybeConfigure = () => {
            if (this.hasFocus) {
                setTimeout(() => this.configure(), 250)
            }
        }

        this.termContainerSubscriptions.subscribe(this.frontend.title$, title => this.zone.run(() => {
            if (!this.disableDynamicTitle) {
                this.setTitle(title)
            }
        }))


        this.termContainerSubscriptions.subscribe(this.frontend.mouseEvent$, event => {
            if (event.type === 'mousedown') {
                if (event.button === 1) {
                    event.preventDefault()
                    if (this.config.store.terminal.pasteOnMiddleClick &&
                        !event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
                        // Consume the same press the document uses for middle-button shortcuts.
                        event.stopPropagation()
                        this.paste()
                    }
                    return
                }
                if (event.which === 3 || event.which === 1 && event.ctrlKey) {
                    this.handleRightMouseDown(event)
                    return
                }
            }
            if (event.type === 'mouseup') {
                if (event.which === 3 || event.which === 1 && event.ctrlKey) {
                    this.handleRightMouseUp(event)
                    return
                }
            }
            if (event.type === 'mousewheel') {
                let wheelDeltaY = 0

                if ('wheelDeltaY' in event) {
                    wheelDeltaY = (event as unknown as WheelEvent)['wheelDeltaY']
                } else {
                    wheelDeltaY = (event as unknown as WheelEvent).deltaY
                }

                if (event.altKey) {
                    event.preventDefault()
                    const delta = Math.round(wheelDeltaY / 50)
                    this.sendInput((delta > 0 ? '\u001bOA' : '\u001bOB').repeat(Math.abs(delta)))
                }
            }
        })

        this.termContainerSubscriptions.subscribe(this.frontend.input$, data => {
            this.sendInput(data)
        })

        // Keep `this.size` synchronously up to date for initial/delayed/transfer
        // callers, while debouncing backend PTY/SSH resizes so continuous window
        // or splitter drags (and 125ms pane layout transitions) only emit a
        // single SIGWINCH / ResizePseudoConsole once the final size settles.
        this.termContainerSubscriptions.subscribe(this.frontend.resize$, ({ columns, rows }) => {
            this.size = { columns, rows }
        })

        this.termContainerSubscriptions.subscribe(this.frontend.resize$.pipe(debounceTime(200)), ({ columns, rows }) => {
            this.logger.debug(`Resizing to ${columns}x${rows}`)
            this.size = { columns, rows }
            if (this.isTerminating) {
                return
            }
            this.zone.run(() => {
                if (this.session?.open) {
                    this.session.resize(columns, rows)
                }
            })
        })

        this.termContainerSubscriptions.subscribe(this.platform.displayMetricsChanged$, maybeConfigure)
        this.termContainerSubscriptions.subscribe(this.hostWindow.windowMoved$, maybeConfigure)
    }

    setSession (session: BaseSession|null, destroyOnSessionClose = false): void {
        if (session) {
            if (this.session) {
                this.setSession(null)
            }
            this.detachSessionHandlers()
            this.session = session
            this.attachSessionHandlers(destroyOnSessionClose)
        } else {
            this.detachSessionHandlers()
            this.session = null
        }
        this.sessionChanged.next(session)
    }

    @HostBinding('class.with-title-inset') get hasTitleInset (): boolean {
        return this.hostApp.platform === Platform.macOS && this.config.store.appearance.tabsLocation !== 'top'
    }

    protected attachSessionHandler <T> (observable: Observable<T>, handler: (v: T) => void): void {
        this.sessionHandlers.subscribe(observable, handler)
    }

    protected attachSessionHandlers (destroyOnSessionClose = false): void {
        if (!this.session) {
            throw new Error('Session not set')
        }

        this.session.setWriteBarrier(() => this.frontendWriteLock)

        this.attachSessionHandler(this.session.output$, data => {
            if (this.enablePassthrough) {
                this.output.next(data)
                this.write(data)
            }
        })

        this.attachSessionHandler(this.session.binaryOutput$, data => {
            if (this.enablePassthrough) {
                this.binaryOutput.next(data)
            }
        })

        this.attachSessionHandler(this.session.closed$, () => {
            this.onSessionClosed(destroyOnSessionClose)
        })

        this.attachSessionHandler(this.session.destroyed$, () => {
            this.onSessionDestroyed()
        })

        this.attachSessionHandler(this.session.oscProcessor.copyRequested$, content => {
            void this.handleOSC52Copy(content)
        })
    }

    private async handleOSC52Copy (content: string): Promise<void> {
        const mode: string = this.config.store.terminal.osc52 ?? 'prompt'
        if (mode === 'off') {
            return
        }
        if (mode === 'prompt') {
            if (this.osc52PromptOpen) {
                return
            }
            this.osc52PromptOpen = true
            try {
                const preview = content.length > 500
                    ? `${content.slice(0, 500)}… (${content.length} chars)`
                    : content
                const result = await this.platform.showMessageBox({
                    type: 'warning',
                    message: this.translate.instant('Allow terminal application to copy to clipboard?'),
                    detail: preview,
                    buttons: [
                        this.translate.instant('Copy'),
                        this.translate.instant('Cancel'),
                    ],
                    defaultId: 1,
                    cancelId: 1,
                })
                if (result.response !== 0 || this.isTerminating) {
                    return
                }
            } finally {
                this.osc52PromptOpen = false
            }
        }
        this.platform.setClipboard({ text: content })
        this.notifications.notice(this.translate.instant('Copied'))
    }

    /**
     * Method called when session is closed.
     */
    protected onSessionClosed (destroyOnSessionClose = false): void {
        // Pinning only guards against manual close (see AppService.closeTab);
        // a shell exiting closes the tab normally per behaviorOnSessionEnd.
        if (destroyOnSessionClose || this.shouldTabBeDestroyedOnSessionClose()) {
            this.destroy()
        }
    }

    /**
     * Return true if tab should be destroyed on session closed.
     */
    protected shouldTabBeDestroyedOnSessionClose (): boolean {
        const behavior = this.profile.behaviorOnSessionEnd
        return behavior === 'close' || behavior === 'auto' && this.isSessionExplicitlyTerminated()
    }

    /**
     * Method called when session is destroyed. Set the session to null
     */
    protected onSessionDestroyed (): void {
        this.setSession(null)
    }

    protected detachSessionHandlers (): void {
        this.session?.setWriteBarrier(null)
        this.sessionHandlers.cancelAll()
    }

    protected startSpinner (text?: string): void {
        this.spinner.start(text)
    }

    protected stopSpinner (): void {
        this.spinner.stop()
    }

    protected async withSpinnerPaused (work: () => any): Promise<void> {
        return this.spinner.withPaused(work)
    }

    /**
     * Return true if the user explicitly exit the session
     */
    protected isSessionExplicitlyTerminated (): boolean {
        return false
    }
}
