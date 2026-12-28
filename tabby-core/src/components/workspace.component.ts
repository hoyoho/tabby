import { AsyncSubject, Observable, Subject, Subscription, takeUntil } from 'rxjs'
import { Component, Injectable, HostBinding, ViewChild, ViewChildren, ViewContainerRef, EmbeddedViewRef, AfterViewInit, OnDestroy, Injector, NgZone, ElementRef, QueryList, ChangeDetectorRef } from '@angular/core'
import { BaseTabComponent, BaseTabProcess, GetRecoveryTokenOptions } from './baseTab.component'
import { TopLevelTab } from '../api/topLevelTab'
import { TabRecoveryProvider, RecoveryToken } from '../api/tabRecovery'
import { TabsService, NewTabParameters } from '../services/tabs.service'
import { HotkeysService } from '../services/hotkeys.service'
import { TabRecoveryService } from '../services/tabRecovery.service'
import { PlatformService } from '../api/platform'
import { AppService } from '../services/app.service'
import { TranslateService } from '@ngx-translate/core'
import { ActionSurface } from '../api/action'
import { actionsToMenuItems } from '../api/adapters'
import { ActionRegistry } from '../services/action.service'

import { SplitDirection, SplitContainer, Pane, TabView, SPLITTER_BAND, SplitSpannerInfo, SplitTabPaneHeaderData, findPaneForTab, findParentContainer, collectPanes, sideDirectionOf, addPaneInto, cleanNode, PanePlacement, layoutTree } from './workspace.layout'
export { SplitOrientation, SplitDirection, SplitContainer, Pane, TabView, SPLITTER_BAND, minSizeOf, SplitSpannerInfo, SplitTabPaneHeaderData } from './workspace.layout'
import { PaneDragController, PaneDragHost, DragHintState, NativeDragPayload, TABBY_DRAG_MIME, PaneHit, dragLeftDocument } from './workspace.dragDrop'
import { paneHitAt, headerHitAt, type HeaderHit } from './workspace.hitTest'
import { applyPaneTabMarquee, paneTabLabelOf, paneTabTitleOverflow, refreshPaneTabOverflowStates } from './workspace.paneTabs'
import { PaneNavigation, PaneNavigationHost } from './workspace.navigation'
import { HostAppService } from '../api/hostApp'
import { HostWindowService } from '../api/hostWindow'
import { SessionTab } from '../api/session'

/**
 * Split tab is a tab (a "window"/workspace) that can hold multiple panes,
 * each of which can host multiple tabs. You'll mainly encounter it inside
 * [[AppService]].tabs
 */
@Component({
    selector: 'split-tab',
    template: `
        <ng-container #vc></ng-container>
        <split-tab-spanner
            *ngFor='let spanner of _spanners; trackBy: spannerBy'
            [container]='spanner.container'
            [index]='spanner.index'
            [x]='spannerGeom(spanner).x'
            [y]='spannerGeom(spanner).y'
            [w]='spannerGeom(spanner).w'
            [h]='spannerGeom(spanner).h'
            (change)='onSpannerAdjusted(spanner)'
            (resizing)='onSpannerResizing($event)'
        ></split-tab-spanner>
<div
            *ngFor='let header of _paneHeaders; trackBy: paneHeaderBy'
            class='pane-header'
            (dblclick)='duplicatePaneActiveSession($event, header.pane)'
            [ngStyle]='{left: header.x + "px", top: header.y + "px", width: header.w + "px", height: header.h + "px"}'
        >
            <div class='pane-tabs-scroll' #paneTabScroll (scroll)='onPaneTabsScroll(header.pane, $event)'>
                <span
                    *ngFor='let paneTab of header.pane.tabs; trackBy: paneTabBy; let idx = index'
                    class='pane-tab'
                    [class.focused]='isPaneTabFocused(header.pane, paneTab)'
                    [class.pane-tab-appear]='appearingTabs.has(paneTab)'
                    (animationend)='onPaneTabAppearanceEnd($event, paneTab)'
                    [class.same-pane]='isFocusedPane(header.pane)'
                    [class.other-pane-active]='isPaneTabActiveOtherPane(header.pane, paneTab)'
                    (click)='activatePaneTab(header.pane, paneTab)'
                    (dblclick)='duplicatePaneActiveTab($event, header.pane, paneTab)'
                    (contextmenu)='openPaneTabContextMenu($event, paneTab)'
                    (mouseenter)='onPaneTabMouseEnter($event)'
                    (mouseleave)='onPaneTabMouseLeave($event)'
                    draggable='true'
                    (dragstart)='onPaneTabDragStart($event, paneTab)'
                    (dragend)='onPaneTabDragEnd($event, paneTab)'
                ><i class='fas fa-user-shield pane-tab-admin' *ngIf='isAdminSession(paneTab)'></i><span class='pane-tab-label'>{{paneTab.customTitle || sessionDisplayTitle(paneTab)}}</span></span>
            </div>
            <button
                *ngIf='isPaneTabsOverflowing(header.pane)'
                class='pane-tab-arrow'
                type='button'
                (click)='scrollPaneTabs(header.pane, -1)'
                (dblclick)='$event.stopPropagation()'
                title='Scroll left'
            ><i class='fas fa-chevron-left'></i></button>
            <button
                *ngIf='isPaneTabsOverflowing(header.pane)'
                class='pane-tab-arrow'
                type='button'
                (click)='scrollPaneTabs(header.pane, 1)'
                (dblclick)='$event.stopPropagation()'
                title='Scroll right'
            ><i class='fas fa-chevron-right'></i></button>
        </div>
        <div #dropHint class='pane-drop-hint'></div>
    `,
    styleUrls: ['./workspace.component.scss'],
})
export class WorkspaceComponent extends TopLevelTab implements AfterViewInit, OnDestroy, PaneDragHost, PaneNavigationHost {
    /**
     * Default workspace icon rendered in the tab bar.
     */
    static readonly workspaceIcon = 'fas fa-layer-group'

    /** @hidden */
    private _workspaceIcon: string|null = null

    /** @hidden AppService resolved lazily to avoid a module cycle at boot */
    private _app: AppService|null = null

    private get app (): AppService {
        return this._app!
    }

    /** @hidden */
    @ViewChild('vc', { read: ViewContainerRef }) viewContainer: ViewContainerRef

    /**
     * Top-level split container
     */
    root: SplitContainer

    /** @hidden */
    _recoveredState: any

    /** @hidden */
    _recoveredTitle: string|null = null

    /** @hidden workspace colour restored from the recovery token */
    _recoveredColor: string|null = null

    /** @hidden */
    _profileName: string|null = null

    /** @hidden */
    _spanners: SplitSpannerInfo[] = []

    /** @hidden */
    _paneHeaders: SplitTabPaneHeaderData[] = []

    /** @hidden */
    _paneCells: PanePlacement[] = []

    /** @hidden */
    isEmpty = true

    /** @hidden */
    _spannerResizing = false

    /** @hidden disables pane/zone/header recreation while the user drags a spanner */
    _pixelResizing = false

    /** @hidden cached measured host size (px) so removals/drags don't re-read a zero rect */
    _canvasW = 800
    _canvasH = 600

    @HostBinding('class.resizing') get resizingClass (): boolean { return this._pixelResizing }

    private resizeObserver: ResizeObserver|null = null
    private titleMutationObserver: MutationObserver|null = null
    private _overflowRefreshFrame = 0
    private layoutFrame = false
    private layoutFrameId = 0
    private pendingRafs = new Set<number>()
    private pendingTimers = new Set<ReturnType<typeof setTimeout>>()

    /**
     * Height of the pane header strip, in pixels
     */
    readonly paneHeaderHeight = 28

    /** @hidden */
    focusedTab: SessionTab|null = null
    private viewRefs: Map<SessionTab, EmbeddedViewRef<any>> = new Map()
    private tabCleanup = new Map<SessionTab, { abort: AbortController, detach$: Subject<void> }>()

    /**
     * Broadcast (focus-all) mode: while on, the foreground session of every
     * pane shares keyboard input (keystrokes/paste typed into the focused
     * terminal are replicated to the others) and all of them show a blinking
     * cursor. Deliberately NOT persisted: the flag lives in memory on this
     * workspace instance only, so it survives workspace switches but dies
     * with the workspace (restart/recovery always starts with it off).
     */
    focusAllMode = false

    /** @hidden Pane-tab drag gesture controller (self-contained drag state) */
    private readonly paneDrag: PaneDragController
    /** @hidden Pane/session keyboard navigation + splitter-step controller */
    private readonly paneNav: PaneNavigation

    /** @hidden window/document listeners installed by the drag gesture */
    private dragOverListener: ((event: DragEvent) => void)|null = null
    private dragEnterListener: ((event: DragEvent) => void)|null = null
    private dragLeaveListener: ((event: DragEvent) => void)|null = null
    private blurListener: (() => void)|null = null

    /** @hidden PaneDragHost — only the active top-level workspace is a drop target. */
    get isActiveWorkspace (): boolean {
        return this.app.activeTab === this
    }

    /** @hidden Drag overlay element — driven imperatively during a drag. */
    @ViewChild('dropHint') private dropHint?: ElementRef<HTMLElement>

    /** @hidden Per-pane tab strip scroll containers, in _paneHeaders order. */
    @ViewChildren('paneTabScroll') private paneTabScrolls?: QueryList<ElementRef<HTMLElement>>

    /** @hidden Pane tab scroll positions (px) keyed by pane, restored after relayout. */
    private readonly paneTabScrollLeft = new WeakMap<Pane, number>()
    /** @hidden Panes whose tab strip overflows the header width (arrows shown). */
    private readonly paneTabsOverflowing = new Set<Pane>()

    /** @hidden The currently dragged pane-tab DOM element (live reorder source). */
    private draggedPaneTabEl: HTMLElement|null = null
    /** @hidden Tracks whether live drag rearranged `.pane-tab` DOM nodes directly. */
    private paneTabsDomTouched = false
    /**
     * @hidden Live-reorder session state.
     *
     * Only the dragged tab's element ever moves, so the drag is modelled as
     * (a) the element being moved, (b) the tab it stands for and (c) the DOM
     * order to restore on cancel. The model order is NOT snapshotted here:
     * `pane.tabs` stays authoritative and the commit derives the new order from
     * the dragged element's final DOM position (see [[commitLiveReorder]]).
     */
    private liveReorder: {
        pane: Pane
        scrollEl: HTMLElement
        draggedEl: HTMLElement
        draggedTab: SessionTab
        originalOrder: HTMLElement[]
    }|null = null

    /**
     * @hidden Pane-tab chip re-render token.
     *
     * The live drag moves `.pane-tab` DOM nodes directly, which Angular's
     * `*ngFor` differ never sees (the model is unchanged) — so it will not move
     * them back, and a missed commit/cancel leaves the rendered strip rotated
     * relative to `pane.tabs` (inserts then land at the wrong slot and the
     * context menu targets the wrong tabs). Bumping this after a drag forces the
     * chip views to be re-created from the model, restoring the invariant.
     */
    private paneTabsRevision = 0
    private readonly paneTabKeys = new WeakMap<SessionTab, number>()
    private nextPaneTabKey = 0

    /** @hidden Drag overlay preview state. Setters are the PaneDragHost contract. */
    setDragHint (hint: DragHintState|null): void {
        const visible = hint?.visible ?? false
        const x = hint?.x ?? 0
        const y = hint?.y ?? 0
        const w = hint?.w ?? 0
        const h = hint?.h ?? 0
        if (this._dragHintVisible === visible && this._dragHintX === x && this._dragHintY === y && this._dragHintW === w && this._dragHintH === h) {
            // Hint unchanged — during a stationary drag Chromium keeps re-firing
            // dragover (~350ms), so skipping the update avoids redundant work.
            return
        }
        this._dragHintVisible = visible
        this._dragHintX = x
        this._dragHintY = y
        this._dragHintW = w
        this._dragHintH = h

        // Drive the overlay directly on the DOM. The drag listeners run OUTSIDE
        // the Angular zone, and ANY zone.run() from a drag handler — even a
        // one-shot markForCheck — wedges the whole window's change detection
        // for the rest of the session (clicks/keyboard stop updating).
        // The overlay is purely visual (#dropHint has no Angular bindings),
        // so touch it imperatively and skip change detection entirely.
        const element = this.dropHint?.nativeElement
        if (element) {
            element.classList.toggle('visible', visible)
            element.style.left = `${x}px`
            element.style.top = `${y}px`
            element.style.width = `${w}px`
            element.style.height = `${h}px`
        }
    }

    /** @hidden PaneNavigationHost */
    get paneResizeStep (): number {
        return this.config.store.terminal.paneResizeStep ?? 0.1
    }

    /** @hidden PaneDragHost / PaneNavigationHost */
    elementFor (tab: SessionTab): HTMLElement|undefined {
        const ref = this.viewRefs.get(tab)
        return ref?.rootNodes[0] as HTMLElement|undefined
    }

    /** Drag overlay hint (demo-style preview) */
    _dragHintVisible = false
    _dragHintX = 0
    _dragHintY = 0
    _dragHintW = 0
    _dragHintH = 0

    private tabAdded = new Subject<BaseTabComponent>()
    private tabRemoved = new Subject<BaseTabComponent>()
    private focusChanged = new Subject<BaseTabComponent>()
    private initialized = new AsyncSubject<void>()
    private isDestroyed = false

    get tabAdded$ (): Observable<BaseTabComponent> { return this.tabAdded }

    get tabRemoved$ (): Observable<BaseTabComponent> { return this.tabRemoved }

    /**
     * Fired when a different sub-tab gains focus
     */
    get focusChanged$ (): Observable<BaseTabComponent> { return this.focusChanged }

    /**
     * Fired once tab layout is created and child tabs can be added
     */
    get initialized$ (): Observable<void> { return this.initialized }

    /** Whether a recovery token is still attaching children to this workspace. */
    get isRestoring (): boolean { return !!this._recoveredState && !this.initialized.isStopped }

    /** @hidden */
    constructor (
        private hotkeys: HotkeysService,
        private tabsService: TabsService,
        private tabRecovery: TabRecoveryService,
        private platform: PlatformService,
        private translate: TranslateService,
        private actions: ActionRegistry,
        private injector: Injector,
        private hostApp: HostAppService,
        private hostWindow: HostWindowService,
        private zone: NgZone,
        private changeDetectorRef: ChangeDetectorRef,
    ) {
        super(injector)
        this.root = new SplitContainer()
        this.setTitle(this.translate.instant('Untitled workspace'))

        // Single gesture host for the pane-tab native (HTML5/system DnD) drag.
        this.paneDrag = new PaneDragController(this)
        this.paneNav = new PaneNavigation(this)

        // The OS routes the native drag to whichever window is underneath; each
        // window's active workspace previews the drop zone and resolves drops.
        this.dragOverListener = (event: DragEvent) => this.paneDrag.onNativeDragOver(event)
        this.dragEnterListener = (event: DragEvent) => this.paneDrag.onNativeDragEnter(event)
        this.dragLeaveListener = (event: DragEvent) => {
            if (!this.isActiveWorkspace) { return }
            if (!event.dataTransfer || !event.dataTransfer.types.includes(TABBY_DRAG_MIME)) { return }
            // The pointer left this window (another Electron window, the
            // desktop, or another app): the last dragover hint is now stale.
            // Inter-element moves inside this document do NOT leave the window
            // — dragleave fires on every crossed element with a relatedTarget
            // that still belongs to this document — so only clear when the
            // relatedTarget lives elsewhere (or is null).
            if (!dragLeftDocument(event)) {
                return
            }
            this.paneDrag.clearHint()
        }
        // NOTE: no document-level `drop` listener here. Drop resolution is
        // routed through the single per-window router (AppService), which
        // sends own drags back to the source workspace and foreign drags to
        // the active one — several mounted workspaces each listening on the
        // document cannot disambiguate a drop whose active tab changes
        // mid-handling.
        // The drag surface is DOM-only (no model bindings), so drive it
        // outside the Angular zone: every dragover/dragenter would otherwise
        // schedule a whole-app change detection pass, which is exactly the
        // drag-time CPU spike reported against the old implementation. View
        // updates are done explicitly in setDragHint (scoped detectChanges)
        // only when the highlight actually changes.
        this.zone.runOutsideAngular(() => {
            document.addEventListener('dragover', this.dragOverListener!)
            document.addEventListener('dragenter', this.dragEnterListener!)
            document.addEventListener('dragleave', this.dragLeaveListener!)
        })
        // Last line of defence for a stale preview: native-drag aware or not,
        // losing window focus can sidestep dragleave entirely (e.g. the OS
        // steals the pointer mid-gesture) — drop the highlight right away.
        this.blurListener = () => this.paneDrag.clearHint()
        window.addEventListener('blur', this.blurListener)

        // app.service imports this component and this component imported
        // AppService in the constructor signature → a circular module graph
        // that could trip "Cannot access 'AppService' before initialization".
        // Resolve it lazily from the DI graph instead.
        this._app = this.injector.get(AppService)

        this.focused$.subscribe(() => {
            this.getAllTabs().forEach(x => x.emitFocused())
            if (this.focusedTab) {
                this.focus(this.focusedTab)
            } else {
                this.focusAnyIn(this.root)
            }
            // Coming back to a focus-all workspace: re-assert the blinking
            // cursor on the current foreground sessions (configure() may have
            // restored config-driven blink state meanwhile).
            if (this.focusAllMode) {
                this.applyFocusAllState()
            }
        })
        this.blurred$.subscribe(() => this.getAllTabs().forEach(x => x.emitBlurred()))
        this.visibility$.subscribe(visibility => this.getAllTabs().forEach(x => x.emitVisibility(visibility)))

        this.tabAdded$.subscribe(() => this.updateTitle())
        this.tabRemoved$.subscribe(() => this.updateTitle())

        // Follow pane-active switches while broadcasting: the session that
        // just became a pane's foreground joins, the previous one leaves.
        this.focusChanged$.subscribe(() => {
            if (this.focusAllMode) {
                this.applyFocusAllState()
            }
        })

        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus || !this.focusedTab) {
                return
            }
            switch (hotkey) {
                case 'split-right':
                    this.splitTab(this.focusedTab, 'r')
                    break
                case 'split-bottom':
                    this.splitTab(this.focusedTab, 'b')
                    break
                case 'split-top':
                    this.splitTab(this.focusedTab, 't')
                    break
                case 'split-left':
                    this.splitTab(this.focusedTab, 'l')
                    break
                case 'pane-nav-left':
                    this.paneNav.navigate('l')
                    break
                case 'pane-nav-right':
                    this.paneNav.navigate('r')
                    break
                case 'pane-nav-up':
                    this.paneNav.navigate('t')
                    break
                case 'pane-nav-down':
                    this.paneNav.navigate('b')
                    break
                case 'session-nav-previous':
                    this.paneNav.navigateLinear(-1)
                    break
                case 'session-nav-next':
                    this.paneNav.navigateLinear(1)
                    break
                case 'pane-nav-1':
                    this.paneNav.navigateSpecific(0)
                    break
                case 'pane-nav-2':
                    this.paneNav.navigateSpecific(1)
                    break
                case 'pane-nav-3':
                    this.paneNav.navigateSpecific(2)
                    break
                case 'pane-nav-4':
                    this.paneNav.navigateSpecific(3)
                    break
                case 'pane-nav-5':
                    this.paneNav.navigateSpecific(4)
                    break
                case 'pane-nav-6':
                    this.paneNav.navigateSpecific(5)
                    break
                case 'pane-nav-7':
                    this.paneNav.navigateSpecific(6)
                    break
                case 'pane-nav-8':
                    this.paneNav.navigateSpecific(7)
                    break
                case 'pane-nav-9':
                    this.paneNav.navigateSpecific(8)
                    break
                case 'close-session':
                    this.focusedTab.destroy()
                    break
                case 'focus-all-sessions':
                    this.toggleFocusAll()
                    break
                case 'splitter-top-up':
                    this.paneNav.moveSplitter('up', 1)
                    break
                case 'splitter-top-down':
                    this.paneNav.moveSplitter('up', -1)
                    break
                case 'splitter-bottom-up':
                    this.paneNav.moveSplitter('down', -1)
                    break
                case 'splitter-bottom-down':
                    this.paneNav.moveSplitter('down', 1)
                    break
                case 'splitter-left-left':
                    this.paneNav.moveSplitter('left', 1)
                    break
                case 'splitter-left-right':
                    this.paneNav.moveSplitter('left', -1)
                    break
                case 'splitter-right-left':
                    this.paneNav.moveSplitter('right', -1)
                    break
                case 'splitter-right-right':
                    this.paneNav.moveSplitter('right', 1)
                    break
            }
        })
    }

    /** @hidden */
    async ngAfterViewInit (): Promise<void> {
        if (this._recoveredState) {
            try {
                await this.recoverContainer(this.root, this._recoveredState)
            } catch (err) {
                if (!this._recoveredState.liveTransfer) { throw err }
                this.initialized.error(err)
                return
            }
            // Session components now own the restored state, including any
            // buffered output. Don't retain a second copy of the whole tree.
            this._recoveredState = null
            if (this.isDestroyed) { return }
            this.updateTitle()
            this.layout()
            this.scheduleTimer(() => {
                if (this.hasFocus) {
                    // Re-assert the blinking cursor on each pane's foreground
                    // session only — NEVER focus() every session, that would
                    // clobber the restored per-pane activeTab (a multi-session
                    // pane would end up on its last tab).
                    for (const pane of collectPanes(this.root)) {
                        const tab = pane.tab
                        if (tab) {
                            this.focus(tab)
                        }
                    }
                }
            }, 100)

            // Propagate visibility to new children
            this.emitVisibility(this.visibility.value)
        }
        // Re-apply the workspace-owned colour (survives session churn/restart).
        if (this._recoveredColor !== null) {
            this.color = this._recoveredColor
        }
        this.setupResizeObserver()
        this.setupTitleMutationObserver()
        // Re-measure tab-strip overflow whenever the set of scroll containers
        // changes (panes added/removed) or after their first paint.
        if (this.paneTabScrolls) {
            this.subscribeUntilDestroyed(this.paneTabScrolls.changes, () => this.schedulePaneTabOverflowUpdate())
        }
        this.schedulePaneTabOverflowUpdate()
        this.initialized.next()
        this.initialized.complete()
    }

    private setupResizeObserver (): void {
        const host = this.hostElement()
        if (!host || typeof ResizeObserver === 'undefined') { return }
        this.resizeObserver = new ResizeObserver(() => this.scheduleLayout())
        this.resizeObserver.observe(host)
    }

    /**
     * @hidden Watches pane-tab label text for changes so the `overflowing`
     * class (left-align + no-centre-clip) is applied the moment a session's
     * dynamic title grows past the chip width — not only on hover. Without
     * this, a freshly-lengthened title stays centre-aligned and its leading
     * characters are clipped, reading as if the new name never appeared.
     */
    private setupTitleMutationObserver (): void {
        const host = this.hostElement()
        if (!host || typeof MutationObserver === 'undefined') { return }
        this.zone.runOutsideAngular(() => {
            this.titleMutationObserver = new MutationObserver(mutations => {
                // Ignore high-frequency xterm DOM updates; only refresh when a
                // mutation touches a pane header or pane tab label.
                const touchedHeader = mutations.some(m => {
                    const el = m.target.nodeType === Node.ELEMENT_NODE
                        ? m.target as Element
                        : m.target.parentElement
                    return !!el?.closest('.pane-header, .pane-tab')
                })
                if (touchedHeader) {
                    this.schedulePaneTabOverflowRefresh()
                }
            })
            this.titleMutationObserver.observe(host, {
                subtree: true,
                characterData: true,
                childList: true,
            })
        })
    }

    /**
     * @hidden Re-evaluates every pane-tab label's overflow: toggles the
     * persistent `overflowing` class so long titles are left-aligned, and keeps a
     * marquee that is already running aimed at the title that is on screen (a
     * session that re-titles itself mid-hover, or a chip whose final width has
     * just been reached). Both consumers take their numbers from the same
     * measurement, so they cannot disagree about how much is hidden.
     */
    private refreshPaneTabOverflowStates (): void {
        const host = this.hostElement()
        if (!host) { return }
        refreshPaneTabOverflowStates(host)
    }

    /** @hidden Debounced overflow refresh (rAF-throttled). */
    private schedulePaneTabOverflowRefresh (): void {
        if (this._overflowRefreshFrame) { return }
        this._overflowRefreshFrame = requestAnimationFrame(() => {
            this._overflowRefreshFrame = 0
            this.refreshPaneTabOverflowStates()
        })
    }

    /** @hidden the split-tab host element anchoring all absolutely positioned children */
    private hostElement (): HTMLElement|null {
        const anchor = this.viewContainer.element.nativeElement
        if (!anchor) { return null }
        return (anchor.parentNode ?? anchor) as HTMLElement
    }

    private scheduleRaf (fn: () => void): void {
        if (this.isDestroyed) { return }
        const id = requestAnimationFrame(() => {
            this.pendingRafs.delete(id)
            if (!this.isDestroyed) {
                fn()
            }
        })
        this.pendingRafs.add(id)
    }

    private scheduleTimer (fn: () => void, ms: number): void {
        if (this.isDestroyed) { return }
        const id = setTimeout(() => {
            this.pendingTimers.delete(id)
            if (!this.isDestroyed) {
                fn()
            }
        }, ms)
        this.pendingTimers.add(id)
    }

    private scheduleLayout (): void {
        if (this.layoutFrame || this.isDestroyed) { return }
        this.layoutFrame = true
        this.layoutFrameId = requestAnimationFrame(() => {
            this.layoutFrame = false
            this.layoutFrameId = 0
            if (!this.isDestroyed) {
                this.layout()
            }
        })
    }

    /** @hidden */
    ngOnDestroy (): void {
        this.isDestroyed = true
        // Release callers waiting for the first view pass: the workspace is gone
        // and they must not attach anything to a destroyed container.
        if (!this.initialized.isStopped) {
            this.initialized.complete()
        }
        // An in-flight drag installs document listeners — drop them before
        // teardown so the gesture can't keep a live reference to us.
        if (this.dragOverListener) {
            document.removeEventListener('dragover', this.dragOverListener)
            this.dragOverListener = null
        }
        if (this.dragEnterListener) {
            document.removeEventListener('dragenter', this.dragEnterListener)
            this.dragEnterListener = null
        }
        if (this.dragLeaveListener) {
            document.removeEventListener('dragleave', this.dragLeaveListener)
            this.dragLeaveListener = null
        }
        if (this.blurListener) {
            window.removeEventListener('blur', this.blurListener)
            this.blurListener = null
        }
        this.paneDrag.abort()
        this.resizeObserver?.disconnect()
        this.resizeObserver = null
        this.titleMutationObserver?.disconnect()
        this.titleMutationObserver = null
        if (this._overflowRefreshFrame) {
            cancelAnimationFrame(this._overflowRefreshFrame)
            this._overflowRefreshFrame = 0
        }
        if (this.layoutFrameId) {
            cancelAnimationFrame(this.layoutFrameId)
            this.layoutFrameId = 0
            this.layoutFrame = false
        }
        for (const id of this.pendingRafs) {
            cancelAnimationFrame(id)
        }
        this.pendingRafs.clear()
        for (const id of this.pendingTimers) {
            clearTimeout(id)
        }
        this.pendingTimers.clear()
        this.tabAdded.complete()
        this.tabRemoved.complete()
        this.focusChanged.complete()
        super.ngOnDestroy()
    }

    /** @returns Flat list of all sessions in this workspace */
    getAllTabs (): SessionTab[] {
        return this.root.getAllTabs()
    }

    /**
     * @returns the sessions currently displayed in each pane's foreground
     * (one per pane, `pane.tab`), i.e. the broadcast participants.
     */
    getForegroundTabs (): SessionTab[] {
        return collectPanes(this.root)
            .map(pane => pane.tab)
            .filter((tab): tab is SessionTab => !!tab)
    }

    /** Toggles broadcast (focus-all) mode for this workspace */
    toggleFocusAll (): void {
        this.focusAllMode = !this.focusAllMode
        this.applyFocusAllState()
    }

    /**
     * Syncs the broadcast-participation mark of every session with the current
     * layout: the active session of each pane participates (blinking cursor),
     * background sessions don't.
     */
    private applyFocusAllState (): void {
        for (const pane of collectPanes(this.root)) {
            for (const tab of pane.tabs) {
                tab.setBroadcastFocus(this.focusAllMode && pane.tab === tab)
            }
        }
    }

    getFocusedTab (): SessionTab|null {
        return this.focusedTab
    }

    focus (tab: SessionTab): void {
        this.focusedTab = tab
        const pane = this.getPaneOf(tab)
        if (pane) {
            pane.activeTab = tab
        }
        for (const x of this.getAllTabs()) {
            if (x !== tab) {
                x.emitBlurred()
            }
        }
        tab.emitFocused()
        this.focusChanged.next(tab)

        // Focus never changes geometry: the pane cell and header stay put, only
        // the visible/inactive pane-tab classes may flip. A full layout() here
        // would rebuild every spanner/drop-zone/header and re-style all pane
        // DOM on each click (and on every mousemove with focus-follows-mouse).
        this.refreshPaneFocus()

        // Bring the now-active sub-tab into view so an appended session (or a
        // clicked off-screen tab) isn't left hidden when the strip overflows.
        if (pane) {
            this.scheduleScrollActivePaneTabIntoView(pane)
        }
    }

    /**
     * Cheap focus-only pass: toggles the `pane-tab-inactive` and
     * `globally-focused` classes of the pane-tab DOM without recomputing
     * layout. Called on focus changes so the foreground/background visibility
     * and the global-focus marker stay in sync.
     */
    private refreshPaneFocus (): void {
        for (const [tab, ref] of this.viewRefs) {
            this.applyPaneTabStateClasses(tab, ref.rootNodes[0])
        }
    }

    /**
     * Applies the state classes shared by `refreshPaneFocus` and
     * `positionPane` to a single pane-tab DOM node:
     *  - `pane-tab-inactive`: the session is not its pane's foreground tab
     *    (CSS hides it with `display: none`).
     *  - `globally-focused`: the session's pane holds the global focus
     *    (every pane in focus-all mode) so plugins can dim non-focused panes.
     */
    private applyPaneTabStateClasses (tab: SessionTab, element: Element|null): void {
        if (!element) { return }
        const pane = this.getPaneOf(tab)
        const isActive = pane !== null && pane.tab === tab
        element.classList.toggle('pane-tab-inactive', !isActive)
        element.classList.toggle('globally-focused', pane !== null && this.isFocusedPane(pane))
    }

    /**
     * Whether the given pane tab is considered "focused" for colouring.
     * In focus-all mode every pane's foreground tab participates in the
     * broadcast focus, so they all highlight; otherwise only the single
     * globally focused tab does.
     */
    isPaneTabFocused (pane: Pane, tab: SessionTab): boolean {
        if (this.focusAllMode) {
            return tab === (pane.activeTab ?? pane.tabs[0])
        }
        return tab === this.focusedTab
    }

    /**
     * Whether the pane contains the currently focused tab. In focus-all
     * mode every pane counts (each has a broadcast-focused foreground tab).
     */
    isFocusedPane (pane: Pane): boolean {
        if (this.focusAllMode) {
            return true
        }
        return this.focusedTab !== null && this.getPaneOf(this.focusedTab) === pane
    }

    /**
     * Whether the tab is the active foreground tab of a pane that does
     * NOT contain the globally focused tab, i.e. it is the foreground
     * session of a background split.
     */
    isPaneTabActiveOtherPane (pane: Pane, tab: SessionTab): boolean {
        return tab === (pane.activeTab ?? pane.tabs[0]) && !this.isFocusedPane(pane)
    }

    /** @hidden */
    activatePaneTab (pane: Pane, tab: SessionTab): void {
        pane.activeTab = tab
        this.focus(tab)
    }

    /**
     * Keeps pane-header DOM stable across re-layouts, otherwise the second
     * click of a double-click lands on a freshly recreated node and the
     * browser never fires `dblclick`.
     */
    paneHeaderBy (_index: number, header: SplitTabPaneHeaderData): Pane {
        return header.pane
    }

    // An arrow property, not a method: Angular invokes the trackBy with `this`
    // bound to the differ, so a method would lose the component instance.
    paneTabBy = (_index: number, tab: SessionTab): string => {
        let key = this.paneTabKeys.get(tab)
        if (key === undefined) {
            key = this.nextPaneTabKey++
            this.paneTabKeys.set(tab, key)
        }
        // The revision makes every key change at once, so the differ re-creates
        // the chips in `pane.tabs` order (see [[paneTabsRevision]]).
        return `${this.paneTabsRevision}:${key}`
    }

    /**
     * Rebuilds the pane-tab chips from `pane.tabs`. `detectChanges` is required
     * because a plain change-detection pass would not move the DOM nodes the
     * live drag repositioned by hand — only a key change (the revision) makes
     * the `*ngFor` differ re-create them (see [[paneTabsRevision]]).
     */
    private reRenderPaneTabs (): void {
        this.paneTabsRevision++
        this.changeDetectorRef.detectChanges()
    }

    /** @hidden Whether the given pane's tab strip overflows the header width. */
    isPaneTabsOverflowing (pane: Pane): boolean {
        return this.paneTabsOverflowing.has(pane)
    }

    /** @hidden Saves the live scroll position for a pane as the user scrolls. */
    onPaneTabsScroll (pane: Pane, event: Event): void {
        const el = event.target as HTMLElement
        this.paneTabScrollLeft.set(pane, el.scrollLeft)
    }

    /**
     * @hidden Scrolls a pane's tab strip by roughly one visible page.
     * `direction` is -1 (left) or +1 (right).
     */
    scrollPaneTabs (pane: Pane, direction: number): void {
        const idx = this._paneHeaders.findIndex(h => h.pane === pane)
        const el = this.paneTabScrolls?.toArray()[idx]?.nativeElement
        if (!el) { return }
        const amount = Math.max(el.clientWidth * 0.8, 120)
        el.scrollBy({ left: direction * amount, behavior: 'smooth' })
        this.paneTabScrollLeft.set(pane, el.scrollLeft + direction * amount)
    }

    /**
     * @hidden Scrolls `pane`'s tab strip so its focused (active) sub-tab is
     * visible. Called after a session is appended to a pane (and on any focus
     * change) so a freshly added session isn't left off-screen when the strip
     * overflows. No-op when the active tab already fits in the viewport.
     */
    scrollActivePaneTabIntoView (pane: Pane): void {
        const idx = this._paneHeaders.findIndex(h => h.pane === pane)
        const el = this.paneTabScrolls?.toArray()[idx]?.nativeElement
        if (!el) { return }
        // Resolve the active sub-tab's header by index rather than the
        // `.focused` class: the class is applied by Angular's [class.focused]
        // binding, which may not have re-run when `focus` is invoked from a
        // drag-commit handler outside the Angular zone.
        const firstTab = pane.tabs.length > 0 ? pane.tabs[0] : null
        const activeTab = pane.activeTab ?? firstTab
        if (!activeTab) { return }
        const tabIdx = pane.tabs.indexOf(activeTab)
        if (tabIdx < 0) { return }
        const tabEls = el.querySelectorAll(':scope > .pane-tab')
        const active = tabEls[tabIdx] as HTMLElement | undefined
        if (!active) { return }
        const elRect = el.getBoundingClientRect()
        const tabRect = active.getBoundingClientRect()
        const pad = 8
        if (tabRect.left < elRect.left) {
            el.scrollLeft -= elRect.left - tabRect.left + pad
        } else if (tabRect.right > elRect.right) {
            el.scrollLeft += tabRect.right - elRect.right + pad
        }
        this.paneTabScrollLeft.set(pane, el.scrollLeft)
    }

    /** @hidden Scrolls the active pane tab into view after the next paint, so a
     *  just-appended sub-tab has been rendered into the strip. Re-runs once the
     *  `pane-tab-in` width animation (260ms) has settled — the first pass
     *  measures the tab mid-grow and would leave the final 160px tab
     *  half-hidden. */
    private scheduleScrollActivePaneTabIntoView (pane: Pane): void {
        this.scheduleRaf(() => {
            this.scheduleRaf(() => this.scrollActivePaneTabIntoView(pane))
        })
        // The duplicated sub-tab animates width 0 -> 160px over 260ms; re-measure
        // after it settles so the whole chip lands in view.
        this.scheduleTimer(() => this.scrollActivePaneTabIntoView(pane), 300)
    }

    /**
     * @hidden Measures every pane header's scroll container to decide whether
     * the tab strip overflows (arrows shown) and restores the saved scroll
     * position. Must run AFTER Angular has rendered the latest _paneHeaders.
     */
    private updatePaneTabOverflow (): void {
        const headers = this._paneHeaders
        const scrolls = this.paneTabScrolls?.toArray() ?? []
        this.paneTabsOverflowing.clear()
        headers.forEach((header, i) => {
            const scrolled = i < scrolls.length ? scrolls[i] : undefined
            const el = scrolled?.nativeElement
            if (!el) { return }
            // A 1px tolerance rounds off sub-pixel jitter from flex layout.
            if (el.scrollWidth > el.clientWidth + 1) {
                this.paneTabsOverflowing.add(header.pane)
            }
            const saved = this.paneTabScrollLeft.get(header.pane) ?? 0
            if (saved !== el.scrollLeft) {
                el.scrollLeft = saved
            }
        })
    }

    /**
     * @hidden Schedules overflow measurement after the current layout pass has
     * been committed to the DOM.
     */
    private schedulePaneTabOverflowUpdate (): void {
        this.scheduleRaf(() => {
            this.scheduleRaf(() => {
                this.updatePaneTabOverflow()
                // Also (re)evaluate per-tab title overflow so freshly rendered
                // long titles are left-aligned instead of centre-clipped.
                this.refreshPaneTabOverflowStates()
            })
        })
    }

    /**
     * Keeps splitter DOM stable across re-layouts so a double-click on the
     * divider isn't broken by the intermediate `layout()` rebuilding the node.
     * Keyed on the container's stable `uid` (stringifying the container itself
     * would collapse every container to "[object Object]", colliding keys of
     * different containers that share an index).
     */
    spannerBy (_index: number, spanner: SplitSpannerInfo): string {
        return `${spanner.container.uid}:${spanner.index}`
    }

    /**
     * Current pixel box of a splitter (gutter-aligned). Drives the component's
     * Inputs on each relayout so the reused (trackBy'd) spanner repositions.
     */
    spannerGeom (spanner: SplitSpannerInfo): { x: number, y: number, w: number, h: number } {
        const c = spanner.container
        const off = c.pixelOffsets[spanner.index] ?? 0
        return c.orientation === 'v'
            ? { x: c.x, y: c.y + off - SPLITTER_BAND, w: c.w, h: SPLITTER_BAND }
            : { x: c.x + off - SPLITTER_BAND, y: c.y, w: SPLITTER_BAND, h: c.h }
    }

    /**
     * Pane-tab label resolution order:
     * 1. user rename (customTitle) — pinned, always wins
     * 2. profile disables dynamic titles — label stays on the stable profile name
     * 3. otherwise follow the live session title (which starts as the profile
     *    name at launch and then tracks the shell's OSC title updates)
     */
    sessionDisplayTitle (tab: SessionTab): string {
        if (tab.customTitle) {
            return tab.customTitle
        }
        if (tab.disableDynamicTitle) {
            return tab.getProfile()?.name ?? tab.title
        }
        // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
        return tab.title || tab.getProfile()?.name || ''
    }

    isAdminSession (tab: SessionTab): boolean {
        return tab.getProfile()?.options?.runAsAdministrator === true
    }

    /**
     * Double-click a pane header (empty strip) → duplicate the pane's active session.
     */
    async duplicatePaneActiveSession (event: MouseEvent, pane: Pane): Promise<void> {
        event.preventDefault()
        event.stopPropagation()
        const active = pane.tab
        if (active) {
            await this.duplicateSession(active)
        }
    }

    /**
     * Double-click a specific session tab → duplicate just that session.
     */
    async duplicatePaneActiveTab (event: MouseEvent, _pane: Pane, tab: SessionTab): Promise<void> {
        event.preventDefault()
        event.stopPropagation()
        await this.duplicateSession(tab)
    }

    /**
     * Focuses the first available tab inside the given [[SplitContainer]]
     */
    focusAnyIn (parent?: SessionTab | SplitContainer | Pane): void {
        if (!parent) {
            return
        }
        if (parent instanceof SplitContainer) {
            this.focusAnyIn(parent.children[0])
        } else if (parent instanceof Pane) {
            if (!parent.tabs.length) {
                return
            }
            this.focus(parent.tabs[parent.tabs.includes(parent.activeTab!) ? parent.tabs.indexOf(parent.activeTab!) : 0])
        } else {
            this.focus(parent)
        }
    }

    addTab (tab: SessionTab, relative: SessionTab|null, side: SplitDirection): Promise<void> {
        return this.addTabAt(tab, relative, side)
    }

    /** @hidden */
    async openPaneTabContextMenu (event: MouseEvent, tab: SessionTab): Promise<void> {
        event.preventDefault()
        // Provider sections come pre-grouped from the registry (one separator
        // between adjacent provider sections), mirroring the legacy loop.
        const actions = await this.actions.getAsync(ActionSurface.TabContext, { tab, tabHeader: true })
        let items = actionsToMenuItems(actions, { tab })

        // A session menu only shows session-level operations. Workspace-only
        // entries ("Close other workspaces", the above/below/left/right family)
        // and profile-saving must never reach the pane-tab context menu.
        // Core-provider items carry a stable id (see tabContextMenu.ts); the
        // translated-label set is a fallback for third-party providers that
        // still have no id.
        const workspaceOnlyLabels = new Set([
            this.translate.instant('Close other workspaces'),
            this.translate.instant('Close workspaces to the left'),
            this.translate.instant('Close workspaces to the right'),
            this.translate.instant('Close workspaces above'),
            this.translate.instant('Close workspaces below'),
            this.translate.instant('Save as profile'),
            this.translate.instant('Color'),
            // "create a new session" family — session menus carry no + button
            this.translate.instant('New session'),
            this.translate.instant('New admin session'),
            this.translate.instant('New with profile'),
        ])
        const workspaceOnlyIds = new Set([
            'context:close-other-workspaces',
            'context:close-workspaces-above',
            'context:close-workspaces-below',
            'context:save-layout-as-profile',
            'context:color',
        ])
        items = items.filter(item => !workspaceOnlyIds.has(item.id!) && !workspaceOnlyLabels.has(item.label!))

        // The close family — "Close" plus the pane-scoped bulk close items —
        // is the primary action group for a session: keep it together on top
        // of the menu, visually separated from the remaining entries.
        const closeFamilyIds = new Set([
            'context:close-sessions-to-the-left',
            'context:close-sessions-to-the-right',
            'context:close-sessions-all-in-pane',
        ])
        const closeLabel = this.translate.instant('Close')
        const isCloseFamily = (item: { id?: string, label?: string }): boolean =>
            item.id !== undefined && closeFamilyIds.has(item.id) || item.label === closeLabel
        const closeFamily = items.filter(isCloseFamily)
        if (closeFamily.length) {
            items = items.filter(item => !isCloseFamily(item))
            items.unshift(...closeFamily, { type: 'separator' })
        }

        if (items.length) {
            this.platform.popupContextMenu(items, event)
        }
    }

    /* ------------------------------------------------------------------ */
    /* Native (HTML5/system DnD) pane-tab drag                             */
    /* (gesture logic lives in PaneDragController)                          */
    /* ------------------------------------------------------------------ */

    /** @hidden */
    onPaneTabDragStart (event: DragEvent, tab: SessionTab): void {
        const el = event.currentTarget as HTMLElement
        // Mark the chip being dragged. The live reorder slides the dragged
        // element itself, and a non-focused chip shares its colour with every
        // neighbour, so without a dedicated state the reorder is only visible
        // when the dragged tab happens to be the accent-coloured focused one.
        el.classList.add('dragging')
        this.draggedPaneTabEl = el
        this.paneDrag.beginNativeDrag(event, tab)
    }

    /** @hidden */
    onPaneTabDragEnd (event: DragEvent, _tab: SessionTab): void {
        (event.currentTarget as HTMLElement).classList.remove('dragging')
        this.draggedPaneTabEl = null
        this.paneDrag.endNativeDrag(event)
        if (this.paneTabsDomTouched) {
            this.paneTabsDomTouched = false
            this.reRenderPaneTabs()
        }
    }

    /**
     * @hidden Hover a pane-tab: if its title overflows the fixed-width chip,
     * kick off a marquee animation that scrolls the label left so the hidden
     * trailing portion is readable. Measured imperatively because overflow
     * depends on the rendered text width.
     */
    onPaneTabMouseEnter (event: MouseEvent): void {
        const tab = event.currentTarget as HTMLElement
        const label = paneTabLabelOf(tab)
        if (!label) { return }
        applyPaneTabMarquee(tab, paneTabTitleOverflow(tab, label))
    }

    /** @hidden Stop the marquee when the pointer leaves the tab. */
    onPaneTabMouseLeave (event: MouseEvent): void {
        const tab = event.currentTarget as HTMLElement
        tab.classList.remove('marquee')
    }

    /** Freshly duplicated sessions, animated while present in this set. */
    protected appearingTabs = new WeakSet<SessionTab>()

    /** @hidden Clear the appear-animation flag once the tab finished expanding. */
    onPaneTabAppearanceEnd (event: AnimationEvent, tab: SessionTab): void {
        // `animationend` also bubbles up from the label's own animations, and the
        // chip's entrance animation has to be told apart from them without
        // `animationName`: Angular scopes this component's styles by renaming the
        // @keyframes (they get prefixed with the component's content attribute),
        // so the event's name never equals the one written in the stylesheet.
        // The event origin is name-independent: only an animation of the chip
        // itself fires on the element carrying the listener.
        if (event.target !== event.currentTarget) {
            return
        }
        this.appearingTabs.delete(tab)
        // The chip has just reached its final width: re-measure so a marquee that
        // was started while it was still expanding scrolls the right distance.
        this.schedulePaneTabOverflowRefresh()
    }

    /** @hidden PaneDragHost */
    beginNativeDrag (dragId: string, savedState: any): void {
        // Register as OUR OWN drag first: a drop of it re-dispatched after the
        // move already settled (the target workspace is active by then) must
        // never fall into the cross-window restore path and duplicate the
        // session onto the same PTY.
        this.app.registerOwnDrag(dragId)
        this.hostApp.nativeDragStart(dragId, savedState)
    }

    /** @hidden PaneDragHost */
    async serializeSessionForDrag (tab: SessionTab): Promise<any|null> {
        return this.tabRecovery.getFullRecoveryToken(tab, { includeState: true, includeTerminalModes: true })
    }

    /** @hidden PaneDragHost */
    updateNativeDragState (dragId: string, state: unknown): void {
        this.hostApp.nativeDragStateUpdate(dragId, state)
    }

    /** @hidden PaneDragHost */
    endNativeDrag (dragId: string): void {
        this.hostApp.nativeDragEnd(dragId)
    }

    /** @hidden PaneDragHost */
    hostRect (): { left: number, top: number, width: number, height: number }|null {
        const host = this.hostElement()
        if (!host) {
            return null
        }
        const r = host.getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height }
    }

    /** @hidden Whether this workspace's pane-drag controller owns the drag
      * with the given id (drop routing, see AppService). */
    ownsPaneDrag (dragId: string): boolean {
        return this.paneDrag.ownsDrag(dragId)
    }

    /** @hidden Resolves the drop of this workspace's own pane drag (routed
      * here exclusively by the per-window drop router in AppService). */
    resolveOwnDrop (event: DragEvent): void {
        this.paneDrag.resolveOwnDrop(event)
    }

    /** @hidden PaneDragHost — hit test over the pane CELL boxes; see [[paneHitAt]]. */
    paneHit (x: number, y: number): PaneHit|null {
        const host = this.hostElement()
        const cells = this._paneCells
        if (!host || !cells.length) {
            return null
        }
        return paneHitAt({
            x,
            y,
            origin: host.getBoundingClientRect(),
            cells,
            headerHeight: this.paneHeaderHeight,
        })
    }

    /** @hidden PaneDragHost — hit-test the pane HEADER strips; see [[headerHitAt]]. */
    headerHit (x: number, y: number): HeaderHit|null {
        const host = this.hostElement()
        const cells = this._paneCells
        if (!host || !cells.length) {
            return null
        }
        return headerHitAt({
            x,
            y,
            origin: host.getBoundingClientRect(),
            cells,
            headerHeight: this.paneHeaderHeight,
            host,
        })
    }

    /** @hidden PaneDragHost — begin a live-reorder session by snapshotting the
     *  current DOM order of `pane`'s tab strip. The dragged element's parent
     *  (the `.pane-tabs-scroll` container) is the reorder surface. */
    beginLiveReorder (tab: SessionTab, pane: Pane): void {
        const draggedEl = this.draggedPaneTabEl
        if (!draggedEl) { return }
        const scrollEl = draggedEl.parentElement
        if (!scrollEl) { return }
        const children = Array.from(scrollEl.querySelectorAll(':scope > .pane-tab')) as HTMLElement[]
        this.liveReorder = { pane, scrollEl, draggedEl, draggedTab: tab, originalOrder: children }
    }

    /** @hidden PaneDragHost — move the dragged tab's DOM element to
     *  `targetIndex` (DOM child position) for live visual feedback. Does NOT
     *  touch `pane.tabs`. */
    liveReorderTo (pane: Pane, targetIndex: number): void {
        const state = this.liveReorder
        if (!state || state.pane !== pane) { return }
        const { draggedEl, scrollEl } = state
        const children = Array.from(scrollEl.querySelectorAll(':scope > .pane-tab')) as HTMLElement[]
        const idx = children.indexOf(draggedEl)
        if (idx < 0) { return }
        // `targetIndex` is computed against the live DOM (which still contains
        // the dragged element). After we remove it, slots above `idx` shift
        // left by one — mirror the same adjustment reorderTabInPane used.
        let insertAt = targetIndex
        if (idx < targetIndex) {
            insertAt = targetIndex - 1
        }
        insertAt = Math.max(0, Math.min(insertAt, children.length - 1))
        // The element is already in the target slot when `targetIndex` points
        // at itself or the slot immediately after it (insert-before-self or
        // insert-before-next both leave it in place).
        if (targetIndex === idx || targetIndex === idx + 1) { return }
        scrollEl.removeChild(draggedEl)
        const afterRemoval = Array.from(scrollEl.querySelectorAll(':scope > .pane-tab')) as HTMLElement[]
        const insertBefore = afterRemoval[insertAt] ?? null
        scrollEl.insertBefore(draggedEl, insertBefore)
        this.paneTabsDomTouched = true
    }

    /**
     * @hidden PaneDragHost — commit the live-reordered position back into
     * `pane.tabs`, keeping the dragged tab active.
     *
     * The strip is reordered live OUTSIDE the Angular zone, so the DOM order
     * cannot be read back as a positional map onto `pane.tabs`: a stale or
     * interleaved render would silently permute the model. But only the dragged
     * tab's element ever moves — every other element keeps the relative order it
     * has in the array — so the dragged element's final DOM index IS the array
     * slot it belongs at. That single fact is all the commit needs.
     */
    commitLiveReorder (pane: Pane): void {
        const state = this.liveReorder
        this.liveReorder = null
        if (state && state.pane === pane) {
            const { draggedEl, draggedTab } = state
            const idx = pane.tabs.indexOf(draggedTab)
            if (idx >= 0) {
                const children = Array.from(state.scrollEl.querySelectorAll(':scope > .pane-tab')) as HTMLElement[]
                const slot = children.indexOf(draggedEl)
                // The live DOM must still describe the same set of tabs; otherwise
                // the preview desynced from the model and committing would guess.
                if (slot >= 0 && children.length === pane.tabs.length) {
                    pane.tabs.splice(idx, 1)
                    pane.tabs.splice(slot, 0, draggedTab)
                }
            }
            pane.activeTab = draggedTab
            this.focus(draggedTab)
            this.cleanRoot()
        }
        // Rebuild the strip from the model: the DOM was moved by hand, and a
        // plain CD pass would leave it as-is.
        if (state) {
            this.paneTabsDomTouched = false
            this.reRenderPaneTabs()
        }
    }

    /** @hidden PaneDragHost — restore `pane`'s tab strip to its pre-drag DOM
     *  order (drag cancelled or pointer left the header). When `rebuildView` is
     *  false (pointer left header mid-drag), restore DOM order in-place without
     *  re-creating chips so the dragged element stays attached and keeps its
     *  `(dragend)` listener; defer view sync until the drag finishes. */
    cancelLiveReorder (pane: Pane, rebuildView = false): void {
        const state = this.liveReorder
        this.liveReorder = null
        if (!state) {
            if (rebuildView && this.paneTabsDomTouched) {
                this.paneTabsDomTouched = false
                this.reRenderPaneTabs()
            }
            return
        }
        // Re-append children in the captured original order. appendChild on an
        // already-attached node moves it, so this is a single pass.
        if (state.pane === pane) {
            for (const el of state.originalOrder) {
                state.scrollEl.appendChild(el)
            }
        }
        if (rebuildView && this.paneTabsDomTouched) {
            this.paneTabsDomTouched = false
            this.reRenderPaneTabs()
        }
    }

    /** @hidden PaneDragHost */
    onNativeDragCommitted (handler: (dragId: string) => void): Subscription {
        return this.hostApp.nativeDragCommitted$.subscribe(handler)
    }

    /** @hidden PaneDragHost */
    keepSessionAlive (tab: SessionTab, alive: boolean): void {
        const session = (tab as any).session
        if (session && typeof session.keepPTYAlive === 'boolean') {
            session.keepPTYAlive = alive
        }
    }

    /** Sets keepPTYAlive on every session in this workspace (cross-window gestures). */
    keepAllSessionsAlive (alive: boolean): void {
        for (const s of this.getAllTabs()) {
            this.keepSessionAlive(s, alive)
        }
    }

    /** @hidden PaneDragHost */
    async acceptProfileIntoWorkspace (payload: NativeDragPayload, x: number, y: number): Promise<boolean> {
        let dragState = payload.savedState
        // The source registers the session's FULL recovery token out-of-band
        // (see PaneDragController.beginNativeDrag), carrying the tab type plus
        // the connection/PTY id needed to re-attach. The token is serialized
        // asynchronously, so a very fast drop may find the entry still empty —
        // retry briefly (parity with the native workspace drop path).
        if (payload.dragId && !(dragState && typeof dragState === 'object' && typeof dragState.type === 'string')) {
            for (let attempt = 0; attempt < 15 && !(dragState && typeof dragState === 'object' && typeof dragState.type === 'string'); attempt++) {
                await new Promise(resolve => setTimeout(resolve, 100))
                dragState = this.hostApp.nativeDragState(payload.dragId)
            }
        }
        // Recover through the session's own tab type ('app:ssh-tab',
        // 'app:local-tab', …) so e.g. an SSH session is revived by the SSH
        // provider and keeps its live connection — routing every profile through
        // 'app:local-tab' spawns SSH with no command and the session dies,
        // leaving a dangling empty workspace.
        let params: NewTabParameters<BaseTabComponent>|null = null
        if (dragState && typeof dragState === 'object' && typeof dragState.type === 'string') {
            params = await this.tabRecovery.recoverTab(dragState as RecoveryToken)
        }
        if (!params) {
            return false
        }
        // Restore the source tab's live naming state so the receiving tab does
        // not fall back to the profile name (or lose the dynamic-title toggle)
        // until the shell emits its next OSC title.
        params.inputs = params.inputs ?? {}
        params.inputs.title = payload.tabTitle ?? ''
        params.inputs.customTitle = payload.tabCustomTitle ?? ''
        params.inputs.disableDynamicTitle = payload.disableDynamicTitle ?? false
        params.inputs.icon = payload.tabIcon ?? null

        this.app.selectTab(this)

        // Ensure this workspace's viewContainer is initialized BEFORE claiming
        // the drag and attaching live PTY/SSH handles so a brand-new window
        // closing mid-init never steals ownership before rollback.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!this.viewContainer) {
            await this.initialized$.toPromise()
            if (this.isDestroyed) {
                return false
            }
        }

        // Atomically reserve the drag in main before attaching to live PTY/SSH
        // handles so a timed-out or already-claimed drag never steals output.
        if (payload.dragId && !this.hostApp.claimNativeDrag(payload.dragId)) {
            return false
        }
        const session = this.tabsService.create(params as NewTabParameters<SessionTab>)
        if (!session.attachForTransfer()) {
            if (payload.dragId) {
                this.hostApp.releaseNativeDrag(payload.dragId)
            }
            session.destroy()
            return false
        }
        let placed = false
        try {
            // Same placement routing as the in-window gesture: pane header or
            // body centre merges into the hovered pane as a tab; body edges
            // split. Nowhere valid → merge into the focused pane.
            const hHit = this.headerHit(x, y)
            const hit = hHit ? null : this.paneHit(x, y)
            if (hHit) {
                await this.addSessionAt(session, { pane: hHit.pane, side: 'all' })
            } else if (hit && hit.side !== 'all') {
                await this.addTabAt(session, hit.pane.tabs[0] ?? null, hit.side)
            } else if (hit) {
                await this.addSessionAt(session, { pane: hit.pane, side: 'all' })
            } else {
                await this.addTabToPane(session)
            }
            if (!this.hostApp.nativeDragAccepted(payload.dragId)) {
                return false
            }
            placed = true
        } finally {
            if (!placed) {
                if (payload.dragId) {
                    this.hostApp.releaseNativeDrag(payload.dragId)
                }
                this.keepSessionAlive(session, true)
                session.destroy()
            }
        }
        // VSCode parity: a cross-window drop RAISES the receiving window —
        // otherwise a drop that fell through an overlaying app silently lands
        // in a window behind it and looks lost.
        this.hostWindow.bringToFront()
        return true
    }

    /**
     * Adds a session to the currently focused pane (merges it as an extra
     * sub-tab). Used when opening a new connection in an existing workspace.
     */
    async addTabToPane (tab: SessionTab): Promise<void> {
        const pane = this.focusedTab ? this.getPaneOf(this.focusedTab) : null
        if (pane) {
            if (pane.tabs.includes(tab)) {
                // The session already lives in the focused pane: just focus it,
                // never insert the same instance a second time.
                this.focus(tab)
                return
            }
            this.adoptTab(tab)
            await this.insertTabIntoPane(tab, pane)
            this.layout()
            this.updateTitle()
            return
        }
        await this.addTabAt(tab, null, 'r')
    }

    /**
     * Inserts an already-adopted session into `pane` as its active sub-tab,
     * attaches its view (no-op when the tab merely moved within this
     * workspace) and focuses it.
     */
    private async insertTabIntoPane (tab: SessionTab, pane: Pane, after?: SessionTab): Promise<void> {
        // Insert directly to the right of `after` when given (session
        // duplication lands next to its source), otherwise append at the end.
        const idx = after ? pane.tabs.indexOf(after) : -1
        pane.tabs.splice(idx >= 0 ? idx + 1 : pane.tabs.length, 0, tab)
        pane.activeTab = tab
        await this.attachTabView(tab)
        this.focus(tab)
    }

    /**
     * Places a session at a precise pane drop zone — merged into a pane's
     * center or split into a new pane at an edge. Attaches the session's view
     * if it was freshly created (cross-window drops). Used by the cross-window
     * drop path so a session dragged from another window lands at the exact
     * cursor position inside a split workspace.
     * @hidden
     */
    async addSessionAt (tab: SessionTab, zone: { pane: Pane, side: SplitDirection|'all' }): Promise<void> {
        if (zone.side === 'all') {
            const pane = zone.pane
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (!pane || pane.tabs.includes(tab)) {
                return
            }
            this.adoptTab(tab)
            await this.insertTabIntoPane(tab, pane)
            this.layout()
            this.updateTitle()
            return
        }
        await this.addTabAt(tab, zone.pane.tabs[0] ?? null, zone.side)
    }

    /**
     * Duplicates a session (a sub-tab of a pane) as a new session of the SAME
     * pane. Unlike `AppService.duplicateTab` (which is only valid for top-level
     * workspaces), this keeps the copy inside the current workspace.
     */
    async duplicateSession (tab: SessionTab): Promise<SessionTab|null> {
        const dup = await this.tabsService.duplicate(tab) as SessionTab|null
        if (!dup) {
            return null
        }
        const pane = this.getPaneOf(tab)
        if (!pane) {
            dup.destroy()
            return null
        }
        this.adoptTab(dup)
        // Mark for the appear animation (expand + delayed label fade-in);
        // the flag clears when the CSS animation ends.
        this.appearingTabs.add(dup)
        await this.insertTabIntoPane(dup, pane, tab)
        this.onAfterTabAdded(dup)
        this.recoveryStateChangedHint.next()
        return dup
    }

    /**
     * Insert a single session as a new pane at `side` of the pane hosting `relative`
     */
    async addTabAt (tab: SessionTab, relative: SessionTab|null, side: SplitDirection): Promise<void> {
        let relativeView: TabView|null = null
        if (relative) {
            relativeView = this.getPaneOf(relative)
        }
        const pane = new Pane(tab)
        await this.addPane(pane, relativeView, side)
    }

    async addPane (pane: Pane, relative: TabView|null, side: SplitDirection): Promise<void> {
        if (!relative && this.root.children.length === 0) {
            // empty sidebar: become the root pane
            this.root.children.push(pane)
            this.root.ratios.push(1)
            await this.attachPaneTabs(pane)
            this.recoveryStateChangedHint.next()
            this.layout()
            return
        }

        if (!relative) {
            // wrap the root to be able to add a sibling
            const wrapper = new SplitContainer()
            wrapper.orientation = sideDirectionOf(side)
            wrapper.children = [this.root]
            wrapper.ratios = [1]
            this.root = wrapper
            addPaneInto(this.root, pane, relative, side)
            this.recoveryStateChangedHint.next()
            await this.initialized$.toPromise()
            if (this.isDestroyed) {
                return
            }
            await this.attachPaneTabs(pane, { skipIfAttached: true })
            this.root.normalize()
            if (pane.tab) {
                this.focus(pane.tab)
            }
            this.layout()
            return
        }

        const parent = this.getParentOf(relative)
        if (!parent) {
            return
        }
        addPaneInto(parent, pane, relative, side)
        await this.attachPaneTabs(pane, { skipIfAttached: true })
        this.focus(pane.tab!)
        this.layout()
        this.recoveryStateChangedHint.next()
    }

    /**
     * Attaches every tab of a freshly inserted pane to this workspace's view
     * container and runs the shared post-add hook.
     */
    private async attachPaneTabs (pane: Pane, options?: { skipIfAttached?: boolean }): Promise<void> {
        for (const tab of pane.tabs) {
            if (options?.skipIfAttached) {
                if (!this.viewRefs.has(tab)) { await this.attachTabView(tab) }
            } else {
                await this.attachTabView(tab)
            }
            this.onAfterTabAdded(tab)
        }
    }

    /** @returns the [[Pane]] containing `tab` */
    getPaneOf (tab: SessionTab, root?: SplitContainer): Pane|null {
        return findPaneForTab(root ?? this.root, tab)
    }

    removeTab (tab: SessionTab): void {
        const pane = this.getPaneOf(tab)
        if (!pane) {
            tab.destroy()
            return
        }
        // The session leaves this workspace: drop its broadcast mark and
        // immediately tear down per-workspace DOM/RxJS bindings so moving a
        // tab between workspaces never leaks this WorkspaceComponent.
        if (tab instanceof SessionTab) { tab.setBroadcastFocus(false) }
        this.detachTabBindings(tab)
        pane.tabs = pane.tabs.filter(x => x !== tab)
        tab.removeFromContainer()
        tab.parent = null
        this.viewRefs.delete(tab)
        this.tabRemoved.next(tab)

        if (pane.activeTab === tab) {
            pane.activeTab = pane.tabs[0] ?? null
        }
        if (this.focusAllMode) {
            this.applyFocusAllState()
        }
        this.cleanRoot()
        this.updateTitle()
    }

    /**
     * Demo-style cleanup: remove empty panes and collapse containers with a
     * single effective child. Call after any tree mutation.
     */
    cleanRoot (): void {
        let cleaned = cleanNode(this.root)
        if (cleaned instanceof Pane) {
            const wrap = new SplitContainer()
            wrap.children = [cleaned]
            wrap.ratios = [1]
            cleaned = wrap
        }
        this.root = cleaned instanceof SplitContainer ? cleaned : new SplitContainer()
        this.layout()
        if (this.getAllTabs().length === 0) {
            this.destroy()
        } else if (!this.focusedTab || !this.getAllTabs().includes(this.focusedTab)) {
            this.focusAnyIn(this.root)
        }
    }

    replaceTab (tab: BaseTabComponent, newTab: BaseTabComponent): void {
        // Callers only ever swap sessions here (a page host cannot be nested
        // in a pane); SessionTab is structurally BaseTabComponent + the
        // broadcast hook, hence the assertions.
        const pane = this.getPaneOf(tab as SessionTab)
        if (pane) {
            const position = pane.tabs.indexOf(tab as SessionTab)
            if (position < 0) { return }
            const newSession = newTab as SessionTab
            if (tab instanceof SessionTab) { tab.setBroadcastFocus(false) }
            this.detachTabBindings(tab as SessionTab)
            tab.removeFromContainer()
            tab.parent = null
            // The old session leaves this workspace: drop its detached view
            // reference or it stays retained until the whole workspace dies.
            this.viewRefs.delete(tab as SessionTab)
            if (this.focusedTab === tab) {
                this.focusedTab = newSession
            }
            this.tabRemoved.next(tab)
            this.adoptTab(newSession)
            pane.tabs[position] = newSession
            if (pane.activeTab === tab) { pane.activeTab = newSession }
            this.attachTabView(newSession)
            this.onAfterTabAdded(newSession)
            if (this.focusAllMode) {
                this.applyFocusAllState()
            }
            this.recoveryStateChangedHint.next()
            this.updateTitle()
        }
    }

    async splitTab (tab: SessionTab, dir: SplitDirection): Promise<SessionTab|null> {
        const newTab = await this.tabsService.duplicate(tab) as SessionTab|null
        if (newTab) {
            await this.addTabAt(newTab, tab, dir)
        }
        return newTab
    }

    /**
     * @returns the immediate parent split container of `target`
     */
    getParentOf (target: SessionTab | TabView, root?: SplitContainer): SplitContainer|null {
        return findParentContainer(root ?? this.root, target)
    }

    /** @hidden */
    async canClose (): Promise<boolean> {
        return !(await Promise.all(this.getAllTabs().map(x => x.canClose()))).some(x => !x)
    }

    /** @hidden */
    async getRecoveryToken (options?: GetRecoveryTokenOptions): Promise<any> {
        if (options?.includeTerminalModes && this.isRestoring) {
            // A second drag may start while the first restore is still adding
            // children. Never publish a partial (or empty) workspace tree.
            await this.initialized$.toPromise()
            if (this.isDestroyed) {
                return null
            }
        }
        const token = await this.root.serialize(this.tabRecovery, options)
        if (options?.includeTerminalModes) {
            token.liveTransfer = true
        }
        // Persist the workspace-owned colour so an empty or later-recreated
        // workspace keeps its colour across restarts.
        token.color = this.color ?? undefined
        return token
    }

    /** @hidden */
    async getCurrentProcess (): Promise<BaseTabProcess|null> {
        return (await Promise.all(this.getAllTabs().map(x => x.getCurrentProcess()))).find(x => !!x) ?? null
    }

    /** @hidden */
    onSpannerAdjusted (_spanner: SplitSpannerInfo): void {
        this.layout()
    }

    /** @hidden */
    onSpannerResizing (state: boolean): void {
        this._spannerResizing = state
        this._pixelResizing = state
    }

    /**
     * Moves a pane session into another pane (side 'all' → merge into
     * `target.pane`) or into a freshly-created pane at `side` (split, relative
     * to `relativeTab`), removing it from its source pane first. Single shared
     * implementation for the pointer drag gesture (commitDrag) and the native
     * drop zones (onTabDropped).
     */
    dropTabInto (tab: SessionTab, target: { pane: Pane|null, side: SplitDirection|'all', relativeTab?: SessionTab|null }): void {
        const sourcePane = this.getPaneOf(tab)
        if (target.side === 'all') {
            if (!target.pane || sourcePane === target.pane) { return }
            this.removeTabFromPane(sourcePane, tab)
            target.pane.tabs.push(tab)
            target.pane.activeTab = tab
            this.focus(tab)
            this.cleanRoot()
        } else {
            const relativeTab = (target.relativeTab && target.relativeTab !== tab ? target.relativeTab : null)
                ?? target.pane?.tabs.find(t => t !== tab)
                ?? null
            this.removeTabFromPane(sourcePane, tab)
            void this.addTabAt(tab, relativeTab, target.side).finally(() => {
                if (!this.isDestroyed) {
                    this.cleanRoot()
                }
            })
        }
    }

    /**
     * Detach a tab from its current pane without tearing down its view.
     * Sane for pane-to-pane moves within the same split.
     */
    removeTabFromPane (pane: Pane|null, tab: SessionTab): void {
        if (!pane) { return }
        const idx = pane.tabs.indexOf(tab)
        if (idx < 0) { return }
        pane.tabs.splice(idx, 1)
        if (pane.activeTab === tab) {
            pane.activeTab = pane.tabs[Math.min(idx, pane.tabs.length - 1)] ?? null
        }
    }

    /** @hidden PaneDragHost */
    workspaceTargetAt (x: number, y: number): { workspace: WorkspaceComponent, rect: DOMRect } | null {
        // Only the focused workspace's panes are visible, so another workspace
        // is reachable through its top-level tab header in the tab bar. Match
        // headers to tabs by DOM order (the tab bar renders one `tab-header`
        // per entry of `AppService.tabs`, in order).
        const tabs = this.app.tabs
        const headers = document.querySelectorAll('.tab-bar tab-header')
        if (headers.length !== tabs.length) {
            // The renderer may lag a freshly added/removed tab — skip rather
            // than mis-map.
            return null
        }
        for (let i = 0; i < tabs.length; i++) {
            const tab = tabs[i]
            if (tab === this || !(tab instanceof WorkspaceComponent)) {
                continue
            }
            const rect = (headers[i] as HTMLElement).getBoundingClientRect()
            if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
                return { workspace: tab, rect }
            }
        }
        return null
    }

    /** @hidden PaneDragHost */
    async moveSessionToWorkspace (tab: SessionTab, target: WorkspaceComponent): Promise<void> {
        if (target === this || target.isDestroyed || tab.parent !== this) {
            return
        }
        const pane = this.getPaneOf(tab)
        if (!pane) {
            return
        }
        // Detach the session's view without destroying it.
        if (tab instanceof SessionTab) { tab.setBroadcastFocus(false) }
        this.detachTabBindings(tab)
        pane.tabs = pane.tabs.filter(x => x !== tab)
        if (pane.activeTab === tab) {
            pane.activeTab = pane.tabs[0] ?? null
        }
        if (this.focusedTab === tab) {
            this.focusedTab = null
        }
        tab.removeFromContainer()
        tab.parent = null
        this.viewRefs.delete(tab)
        this.tabRemoved.next(tab)
        if (this.focusAllMode) {
            this.applyFocusAllState()
        }
        this.updateTitle()

        // Re-home it into the target workspace (focused pane, or a new pane if
        // the target is empty), then bring that workspace to the front.
        try {
            await target.addTabToPane(tab)
            if (this.app.activeTab !== target) {
                this.app.selectTab(target)
            }
        } finally {
            // Collapse the source tree — if it ended up empty it closes itself,
            // matching the remove-last-tab flow.
            if (!this.isDestroyed) {
                this.cleanRoot()
            }
        }
    }

    destroy (): void {
        for (const tab of [...this.tabCleanup.keys()]) {
            this.detachTabBindings(tab)
        }
        for (const x of this.getAllTabs()) {
            // Only destroy sub-tabs still attached to the view; tabs already
            // detached by `removeTab` must not be destroyed a second time.
            if (this.viewRefs.has(x)) { x.destroy() }
        }
        super.destroy()
    }

    layout (): void {
        this.root.normalize()
        this.isEmpty = this.root.children.length === 0

        const host = this.hostElement()
        if (host) {
            const w = host.clientWidth
            const h = host.clientHeight
            if (w > 0 || h > 0) {
                this._canvasW = w
                this._canvasH = h
            }
        }

        const recreate = !this._pixelResizing
        if (recreate) {
            this._spanners = []
            this._paneHeaders = []
        }

        const result = layoutTree(this.root, 0, 0, this._canvasW, this._canvasH, this.paneHeaderHeight, recreate)
        if (recreate) {
            // Layout-derived view data in the exact recursive order the template expects.
            this._spanners = result.spanners
            this._paneHeaders = result.paneHeaders
        }
        // Live cell boxes (full pane cells, header included) for hit-testing —
        // updated on every pass so panes tracked mid resize stay accurate.
        this._paneCells = result.placements

        // Even mid-pixel-resize the tab DOM must follow the new geometry.
        for (const placement of result.placements) {
            this.positionPane(placement)
        }

        // Re-evaluate tab-strip overflow and restore scroll positions once the
        // freshly sized headers have been painted.
        this.schedulePaneTabOverflowUpdate()
    }

    /** Positions one pane's session DOM under its header strip. */
    private positionPane (placement: PanePlacement): void {
        for (const tab of placement.pane.tabs) {
            const viewRef = this.viewRefs.get(tab)
            if (!viewRef) { continue }
            const element = viewRef.rootNodes[0]
            element.classList.add('child')
            element.classList.add('pane-tab-view')
            this.applyPaneTabStateClasses(tab, element)
            element.style.left = `${placement.x}px`
            element.style.top = `${placement.y + this.paneHeaderHeight}px`
            element.style.width = `${placement.w}px`
            element.style.height = `${Math.max(placement.h - this.paneHeaderHeight, 0)}px`
        }
    }

    clearActivity (): void {
        for (const tab of this.getAllTabs()) { tab.clearActivity() }
        super.clearActivity()
    }

    get icon (): string|null {
        return this._workspaceIcon ?? WorkspaceComponent.workspaceIcon
    }

    set icon (icon: string|null) {
        this._workspaceIcon = icon
    }

    equalize (): void {
        this.root.normalize()
        this.root.equalize()
    }

    updateTitle (): void {
        if (this.disableDynamicTitle) { return }
        if (this.customTitle) { return }
        // A workspace created from a saved layout keeps the profile's name.
        if (this._profileName) {
            this.setTitle(this._profileName)
            return
        }
        // Session-restored workspace keeps the title it had before the restart.
        if (this._recoveredTitle) {
            this.setTitle(this._recoveredTitle)
            return
        }
        // Workspace names are stable: they only change when the user renames
        // them. Don't auto-derive from (or overwrite with) child session titles.
        this.setTitle(this.translate.instant('Untitled workspace'))
    }

    private adoptTab (tab: SessionTab): void {
        if (tab.parent instanceof WorkspaceComponent) { tab.parent.removeTab(tab) }
        tab.removeFromContainer()
        tab.pinned = false // sessions never participate in pinning
        tab.parent = this
        tab.emitVisibility(this.visibility.value)
    }

    private async attachTabView (tab: SessionTab) {
        // Defensive: @ViewChild is null until the view is initialised; the type
        // doesn't reflect that.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!this.viewContainer) {
            // The tab view is only available after the component's view is
            // initialised; a session may be created before that (e.g. right when
            // a brand-new workspace is opened from the profile list).
            await this.initialized$.toPromise()
            if (this.isDestroyed) {
                return
            }
        }
        if (this.viewRefs.has(tab)) {
            // already attached; do not double-insert the same host view
            return
        }
        // Every session that gets its view attached here belongs to this
        // workspace. Setting the parent in this single choke point covers all
        // add paths (first session / split / recovery / cross-workspace move);
        // session consumers rely on `parent` (context menus, switch-profile,
        // cross-workspace drag guard).
        tab.parent = this
        const ref = tab.insertIntoContainer(this.viewContainer)
        this.viewRefs.set(tab, ref)
        this.detachTabBindings(tab)
        const abort = new AbortController()
        const detach$ = new Subject<void>()
        this.tabCleanup.set(tab, { abort, detach$ })
        const hostEl = ref.rootNodes[0] as HTMLElement|undefined
        // Press-to-focus: ANY button focuses the pane under the pointer. The
        // DOM `click` event only ever fires for the primary button, so
        // middle-click paste / right-click menus used to leave the pane
        // unfocused. Registered in the CAPTURE phase: the terminal's own
        // mousedown handler stops propagation for middle/right buttons, which
        // would swallow a bubbling listener before it ever ran. Presses into
        // keyboard-focusable UI (search panel inputs) are skipped so the
        // terminal does not steal their focus.
        hostEl?.addEventListener('mousedown', (event: MouseEvent) => {
            const target = event.target as HTMLElement | null
            if (target?.closest('input, textarea, select, [contenteditable="true"]')) { return }
            if (this.getAllTabs().includes(tab)) { this.focus(tab) }
        }, { capture: true, signal: abort.signal })
        if (this.config.store.terminal.focusFollowsMouse) {
            hostEl?.addEventListener('mousemove', () => {
                if (this._spannerResizing || !this.getAllTabs().includes(tab)) { return }
                this.focus(tab)
            }, { signal: abort.signal })
        }

        const bind = <T>(obs: Observable<T>, fn: (v: T) => void) => {
            this.subscribeUntilDestroyed(obs.pipe(takeUntil(detach$)), fn)
        }
        bind(tab.focused$, () => this.updateTitle())
        bind(tab.titleChange$, () => this.updateTitle())
        bind(tab.activity$, a => a ? this.displayActivity() : this.clearActivity())
        bind(tab.progress$, p => this.setProgress(p))
        if (tab.title) { this.updateTitle() }
        bind(tab.recoveryStateChangedHint$, () => this.recoveryStateChangedHint.next())
        bind(tab.destroyed$, () => this.removeTab(tab))
    }

    private detachTabBindings (tab: SessionTab): void {
        const entry = this.tabCleanup.get(tab)
        if (!entry) {
            return
        }
        this.tabCleanup.delete(tab)
        entry.abort.abort()
        entry.detach$.next()
        entry.detach$.complete()
    }

    private onAfterTabAdded (tab: SessionTab) {
        setImmediate(() => {
            if (this.isDestroyed) {
                return
            }
            this.layout()
            this.tabAdded.next(tab)
            this.focus(tab)
        })
    }

    private async recoverContainer (root: SplitContainer, state: any) {
        const children: (SplitContainer | Pane)[] = []
        root.orientation = state.orientation
        root.ratios = state.ratios
        root.children = children
        for (const childState of state.children) {
            if (!childState) { continue }
            if (childState.type === 'app:split-tab') {
                const child = new SplitContainer()
                children.push(child)
                await this.recoverContainer(child, childState)
                if (this.isDestroyed) { return }
            } else if (childState.type === 'app:split-tab-pane') {
                const pane = new Pane()
                // Keep partially restored children reachable for rollback.
                children.push(pane)
                for (const tabState of childState.tabs ?? []) {
                    const recovered = await this.tabRecovery.recoverTab(tabState)
                    if (this.isDestroyed) { return }
                    if (!recovered) {
                        if (this._recoveredState.liveTransfer) {
                            throw new Error('Missing session recovery provider')
                        }
                        continue
                    }
                    const tab = this.tabsService.create(recovered) as SessionTab
                    tab.pinned = false
                    pane.tabs.push(tab)
                    await this.attachTabView(tab)
                    if (this._recoveredState.liveTransfer && !tab.attachForTransfer()) {
                        throw new Error('Could not reattach a transferred session')
                    }
                }
                pane.activeTab = pane.tabs[Math.min(Math.max(0, childState.active ?? 0), pane.tabs.length - 1)] ?? null
            }
        }
        while (root.ratios.length < root.children.length) {
            root.ratios.push(1)
        }
        root.normalize()
    }
}

/**
 * @deprecated Renamed to {@link WorkspaceComponent}. Kept so existing plugins
 * that reference the old class keep compiling (and `instanceof` keeps working).
 */
export const SplitTabComponent = WorkspaceComponent
// eslint-disable-next-line @typescript-eslint/no-redeclare, @typescript-eslint/no-type-alias
export type SplitTabComponent = WorkspaceComponent

/** @hidden */
@Injectable({ providedIn: 'root' })
export class SplitTabRecoveryProvider extends TabRecoveryProvider<WorkspaceComponent> {
    async applicableTo (recoveryToken: RecoveryToken): Promise<boolean> {
        return recoveryToken.type === 'app:split-tab'
    }

    async recover (recoveryToken: RecoveryToken): Promise<NewTabParameters<WorkspaceComponent>> {
        return {
            type: WorkspaceComponent,
            inputs: {
                _recoveredState: recoveryToken,
                _recoveredTitle: (recoveryToken as any).tabTitle ?? null,
                _recoveredColor: (recoveryToken as any).color ?? null,
            },
        }
    }
}
