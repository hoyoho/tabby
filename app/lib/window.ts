import * as glasstron from 'glasstron'
import { Subject, Observable, debounceTime } from 'rxjs'
import { BrowserWindow, app, ipcMain, IpcMainEvent, Rectangle, Menu, screen, BrowserWindowConstructorOptions, TouchBar, nativeImage, WebContents, nativeTheme } from 'electron'
import ElectronConfig = require('electron-config')
import * as os from 'os'
import * as path from 'path'
import { fileURLToPath } from 'url'
import macOSRelease from 'macos-release'
import { compare as compareVersions } from 'compare-versions'

import type { Application } from './app'
import { parseArgs } from './cli'
import { parseTabbyURL, isTabbyURL } from './urlHandler'

let DwmEnableBlurBehindWindow: any = null
if (process.platform === 'win32') {
    try {
        DwmEnableBlurBehindWindow = require('@tabby-gang/windows-blurbehind').DwmEnableBlurBehindWindow
    } catch {
        // Windows Application Control (Smart App Control / WDAC) can block the
        // unsigned native module; degrade to no blur instead of crashing main.
    }
}

export interface WindowOptions {
    hidden?: boolean
    /**
     * Explicit window placement (DIP). When provided (workspace detached into
     * a new window), it overrides the persisted windowBounds and skips the
     * off-screen recalculation, so the window appears at the release point.
     */
    x?: number
    y?: number
    width?: number
    height?: number
}

type DockSide = 'off'|'left'|'right'|'top'|'bottom'

/**
 * Mirrors `VibrancyStyle` from tabby-core. Main deliberately avoids importing
 * the renderer bundle, so the union is restated here; the renderer always sends
 * an already-resolved (renderable) style over `window-set-vibrancy`.
 */
type VibrancyStyle = 'off'|'blur'|'acrylic'

abstract class GlasstronWindow extends BrowserWindow {
    blurType: string
    abstract setBlur (_: boolean)
}

const macOSVibrancyType: any = process.platform === 'darwin' ? compareVersions(macOSRelease().version || '0.0', '10.14', '>=') ? 'fullscreen-ui' : 'dark' : null

const activityIcon = nativeImage.createFromPath(`${app.getAppPath()}/assets/activity.png`)

export class Window {
    ready: Promise<void>
    isMainWindow = false
    webContents: WebContents
    private visible = new Subject<boolean>()
    private closed = new Subject<void>()
    private window?: GlasstronWindow
    private windowConfig: ElectronConfig
    private windowBounds?: Rectangle
    private closing = false
    private forceCloseTimer: ReturnType<typeof setTimeout>|null = null
    private moveEndedTimeout: ReturnType<typeof setTimeout>|null = null
    private resolveReady: (() => void)|null = null
    private lastVibrancy: VibrancyStyle = 'off'
    private disableVibrancyWhileDragging = false
    private touchBarControl: any
    /**
     * ipcMain listeners registered on behalf of this window. They must be
     * removed when the window closes: the handlers check `this.window`, but the
     * closure itself would otherwise retain the destroyed Window (and its
     * config store / webContents) for the lifetime of the main process.
     */
    private ipcListeners: { event: string, listener: (event: IpcMainEvent, ...args: any[]) => void }[] = []

    /**
     * Current dock side of this window. Session-scoped: it is only ever
     * changed by the window's own renderer (View menu) and never persisted.
     */
    private dockSide: DockSide = 'off'

    get visible$ (): Observable<boolean> { return this.visible }
    get closed$ (): Observable<void> { return this.closed }

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
    constructor (private application: Application, private configStore: any, options?: WindowOptions) {
        options = options ?? {}

        this.windowConfig = new ElectronConfig({ name: 'window' })
        this.windowBounds = this.windowConfig.get('windowBoundaries')

        const maximized = this.windowConfig.get('maximized')
        const bwOptions: BrowserWindowConstructorOptions = {
            width: 800,
            height: 600,
            title: 'Tabby',
            minWidth: 400,
            minHeight: 300,
            webPreferences: {
                nodeIntegration: true,
                preload: path.join(__dirname, 'sentry.js'),
                backgroundThrottling: false,
                contextIsolation: false,
            },
            maximizable: true,
            frame: false,
            show: false,
            backgroundColor: '#00000000',
            acceptFirstMouse: true,
        }

        if (options.x !== undefined && options.y !== undefined) {
            // Explicit placement (workspace detach): wins over persisted bounds.
            Object.assign(bwOptions, {
                x: options.x,
                y: options.y,
                ...options.width !== undefined ? { width: options.width } : {},
                ...options.height !== undefined ? { height: options.height } : {},
            })
        } else if (this.windowBounds) {
            Object.assign(bwOptions, this.windowBounds)
            const closestDisplay = screen.getDisplayNearestPoint( { x: this.windowBounds.x, y: this.windowBounds.y } )

            const [left1, top1, right1, bottom1] = [this.windowBounds.x, this.windowBounds.y, this.windowBounds.x + this.windowBounds.width, this.windowBounds.y + this.windowBounds.height]
            const [left2, top2, right2, bottom2] = [closestDisplay.bounds.x, closestDisplay.bounds.y, closestDisplay.bounds.x + closestDisplay.bounds.width, closestDisplay.bounds.y + closestDisplay.bounds.height]

            if ((left2 > right1 || right2 < left1 || top2 > bottom1 || bottom2 < top1) && !maximized) {
                bwOptions.x = Math.round(closestDisplay.bounds.x + closestDisplay.bounds.width / 2 - (bwOptions.width ?? 800) / 2)
                bwOptions.y = Math.round(closestDisplay.bounds.y + closestDisplay.bounds.height / 2 - (bwOptions.height ?? 600) / 2)
            }
        }

        bwOptions.titleBarStyle = 'hidden'
        if (process.platform === 'win32') {
            bwOptions.titleBarOverlay = {
                color: '#00000000',
            }
        }

        if (process.platform === 'darwin') {
            bwOptions.visualEffectState = 'active'
        }

        if (process.platform === 'darwin') {
            this.window = new BrowserWindow(bwOptions) as GlasstronWindow
        } else {
            this.window = new glasstron.BrowserWindow(bwOptions)
        }

        this.webContents = this.window.webContents

        this.window.webContents.once('did-finish-load', () => {
            if (this.isDestroyed()) {
                return
            }
            if (process.platform === 'darwin') {
                this.window!.setVibrancy(macOSVibrancyType)
            }
            // Windows is driven entirely by the renderer: it resolves the
            // stored style to one this machine can render and sends
            // `window-set-vibrancy` during startup. Applying a guess here would
            // only flash the wrong backdrop first (e.g. a solid black window
            // when blurbehind is requested on Windows 10 1803+).

            this.setDarkMode(this.configStore.appearance?.colorSchemeMode ?? 'dark')

            if (!options.hidden) {
                const hasExplicitPosition = options.x !== undefined && options.y !== undefined
                if (maximized && !hasExplicitPosition) {
                    this.window!.maximize()
                } else {
                    this.window!.show()
                }
                this.window!.focus()
                this.window!.moveTop()
            }
        })

        this.window.on('blur', () => {
            if (
                !this.isDestroyed() &&
                this.isDocked() &&
                this.configStore.appearance?.dockHideOnBlur &&
                !BrowserWindow.getFocusedWindow() &&
                this.window!.isEnabled()
            ) {
                this.hide()
            }
        })

        const indexPath = path.resolve(app.getAppPath(), 'dist', 'index.html')
        this.window.loadFile(indexPath)
        this.window.webContents.on('will-navigate', (event, navigationUrl) => {
            try {
                const parsed = new URL(navigationUrl)
                if (parsed.protocol !== 'file:') {
                    event.preventDefault()
                    return
                }
                const targetPath = path.resolve(fileURLToPath(parsed))
                const samePath = process.platform === 'win32'
                    ? targetPath.toLowerCase() === indexPath.toLowerCase()
                    : targetPath === indexPath
                if (!samePath) {
                    event.preventDefault()
                }
            } catch {
                event.preventDefault()
            }
        })

        this.window.webContents.setVisualZoomLevelLimits(1, 1)
        this.window.webContents.setZoomFactor(1)
        const allowedPermissions = new Set([
            'clipboard-read',
            'clipboard-sanitized-write',
            'notifications',
            'serial',
            'hid',
            'usb',
            'fullscreen',
        ])
        const isFileOrigin = (origin?: string|null): boolean => typeof origin === 'string' && origin.startsWith('file://')
        this.window.webContents.session.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
            // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
            const origin = requestingOrigin || details.securityOrigin || details.requestingUrl || wc?.getURL()
            return isFileOrigin(origin) && allowedPermissions.has(permission)
        })
        this.window.webContents.session.setPermissionRequestHandler((_wc, permission, callback, details) => {
            callback(isFileOrigin(details.requestingUrl) && allowedPermissions.has(permission))
        })
        this.window.webContents.session.setDevicePermissionHandler(details => isFileOrigin(details.origin))
        this.window.webContents.session.setSpellCheckerEnabled(false)

        if (process.platform === 'darwin') {
            this.touchBarControl = new TouchBar.TouchBarSegmentedControl({
                segments: [],
                change: index => this.send('touchbar-selection', index),
            })
            this.window.setTouchBar(new TouchBar({
                items: [this.touchBarControl],
            }))
        } else {
            this.window.setMenu(null)
        }

        this.setupWindowManagement()

        this.ready = new Promise(resolve => {
            this.resolveReady = () => {
                this.resolveReady = null
                resolve()
            }
            const listener = (event: IpcMainEvent) => {
                // The window can be closed mid-bootstrap (tear-off merged
                // away): `this.window` is already nulled by the closed handler
                // while the queued app:ready still arrives — guard it, the
                // unhandled throw would take the whole main process down.
                if (this.window && event.sender === this.window.webContents) {
                    this.unlisten('app:ready', listener)
                    this.resolveReady?.()
                }
            }
            this.listen('app:ready', listener)
        })
    }

    makeMain (): void {
        this.isMainWindow = true
        if (this.isDestroyed()) {
            return
        }
        this.window!.webContents.send('host:became-main-window')
    }

    setVibrancy (style: VibrancyStyle, userRequested?: boolean): void {
        if (userRequested ?? true) {
            this.lastVibrancy = style
        }
        if (!this.window || this.window.isDestroyed()) {
            return
        }
        const enabled = style !== 'off'
        if (process.platform === 'win32') {
            if (parseFloat(os.release()) >= 10) {
                this.window.blurType = !enabled ? null : style === 'acrylic' ? 'acrylic' : 'blurbehind'
                try {
                    this.window.setBlur(enabled)
                } catch (error) {
                    console.error('Failed to set window blur', error)
                }
            } else if (DwmEnableBlurBehindWindow) {
                // Pre-Windows-10 blurbehind. The native module is optional (see
                // the guarded require above): when it failed to load this stays
                // null and must degrade to no blur instead of crashing main.
                try {
                    DwmEnableBlurBehindWindow(this.window.getNativeWindowHandle(), enabled)
                } catch (error) {
                    console.error('Failed to set window blur', error)
                }
            }
        } else if (process.platform === 'linux') {
            this.window.setBackgroundColor(enabled ? '#00000000' : '#131d27')
            this.window.setBlur(enabled)
        } else {
            this.window.setVibrancy(enabled ? macOSVibrancyType : null)
        }
    }

    setDarkMode (mode: string): void {
        if (process.platform === 'darwin') {
            if ('light' === mode ) {
                nativeTheme.themeSource = 'light'
            } else if ('auto' === mode) {
                nativeTheme.themeSource = 'system'
            } else {
                nativeTheme.themeSource = 'dark'
            }
        }
    }

    focus (): void {
        if (this.isDestroyed()) {
            return
        }
        this.window!.focus()
    }

    send (event: string, ...args: any[]): void {
        if (this.isDestroyed()) {
            return
        }
        this.window!.webContents.send(event, ...args)
        if (event === 'host:config-change') {
            this.configStore = args[0]
            this.enableDockedWindowStyles(this.isDockedOnTop())
        }
    }

    applyConfigChange (config: any, senderId: number): void {
        this.configStore = config
        if (this.isDestroyed()) {
            return
        }
        this.syncDockingState()
        this.enableDockedWindowStyles(this.isDockedOnTop())
        if (this.webContents.id !== senderId) {
            this.webContents.send('host:config-change', config)
        }
    }

    isDestroyed (): boolean {
        return !this.window || this.window.isDestroyed()
    }

    isFocused (): boolean {
        return !this.isDestroyed() && this.window!.isFocused()
    }

    isVisible (): boolean {
        return !this.isDestroyed() && this.window!.isVisible()
    }

    isDockedOnTop (): boolean {
        return this.isDocked() && (this.configStore.appearance?.dockAlwaysOnTop ?? true)
    }

    isDocked (): boolean {
        return this.dockSide !== 'off'
    }

    private syncDockingState (): void {
        if (!this.window) {
            return
        }
        const docked = this.isDocked()
        if (docked) {
            if (this.window.isMaximized()) {
                this.window.unmaximize()
            }
            if (this.window.isMaximizable()) {
                this.window.setMaximizable(false)
            }
            if (this.window.isMovable()) {
                this.window.setMovable(false)
            }
        } else {
            if (!this.window.isMaximizable()) {
                this.window.setMaximizable(true)
            }
            if (!this.window.isMovable()) {
                this.window.setMovable(true)
            }
        }
    }

    private forceDockedState (): void {
        if (!this.window) {
            return
        }
        // The OS has just finished maximizing; defer the reset so the restore
        // is not raced by the in-flight maximize.
        setTimeout(() => {
            if (!this.window || !this.isDocked()) {
                return
            }
            if (this.window.isMaximized()) {
                this.window.unmaximize()
            }
            if (this.window.isMaximizable()) {
                this.window.setMaximizable(false)
            }
            if (this.window.isMovable()) {
                this.window.setMovable(false)
            }
        }, 1)
    }

    async hide (): Promise<void> {
        if (this.isDestroyed()) {
            return
        }
        if (process.platform === 'darwin') {
            // Lose focus
            Menu.sendActionToFirstResponder('hide:')
            // Don't disable docked window styles when hiding - keep dock hidden if feature is enabled
            if (this.isDockedOnTop()) {
                // Temporarily disable always-on-top and other properties while hidden
                if (this.window!.isAlwaysOnTop()) {
                    this.window!.setAlwaysOnTop(false)
                }
            }
        }
        this.window!.blur()
        this.window!.hide()
    }

    async show (): Promise<void> {
        await this.enableDockedWindowStyles(this.isDockedOnTop())
        if (this.isDestroyed()) {
            return
        }
        this.window!.show()
        this.window!.focus()
    }

    async present (): Promise<void> {
        await this.show()
        if (this.isDestroyed()) {
            return
        }
        this.window!.moveTop()
    }

    passCliArguments (argv: string[], cwd: string, secondInstance: boolean): void {
        const urlArg = argv.find(arg => isTabbyURL(arg))
        if (urlArg) {
            const parsed = parseTabbyURL(urlArg, cwd)
            if (parsed) {
                this.send('cli', parsed, cwd, secondInstance)
            }
        } else {
            const parsed = parseArgs(argv, cwd)
            if (parsed) {
                this.send('cli', parsed, cwd, secondInstance)
            }
        }
    }

    private async enableDockedWindowStyles (enabled: boolean) {
        if (this.isDestroyed()) {
            return
        }
        this.syncDockingState()
        if (process.platform === 'darwin') {
            if (enabled) {
                this.window!.setAlwaysOnTop(true, 'screen-saver', 1)
                if (!this.window!.isVisibleOnAllWorkspaces()) {
                    this.window!.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
                }
                if (this.window!.fullScreenable) {
                    this.window!.setFullScreenable(false)
                }
            } else {
                if (this.window!.isAlwaysOnTop()) {
                    this.window!.setAlwaysOnTop(false)
                }
                if (this.window!.isVisibleOnAllWorkspaces()) {
                    this.window!.setVisibleOnAllWorkspaces(false)
                }
                if (!this.window!.fullScreenable) {
                    this.window!.setFullScreenable(true)
                }
            }
        }
        this.application.refreshDockIcon()
    }

    private setupWindowManagement () {
        this.window.on('show', () => {
            this.visible.next(true)
            this.send('host:window-shown')
        })

        this.window.on('hide', () => {
            this.visible.next(false)
        })

        const moveSubscription = new Observable<void>(observer => {
            const window = this.window
            if (!window) {
                return undefined
            }
            const handler = () => observer.next()
            window.on('move', handler)
            return () => window.removeListener('move', handler)
        }).pipe(debounceTime(250)).subscribe(() => {
            this.send('host:window-moved')
        })

        this.window.on('closed', () => {
            moveSubscription.unsubscribe()
        })

        this.window.on('enter-full-screen', () => this.send('host:window-enter-full-screen'))
        this.window.on('leave-full-screen', () => this.send('host:window-leave-full-screen'))

        this.window.on('maximize', () => {
            if (this.isDocked()) {
                this.forceDockedState()
            }
            this.send('host:window-maximized')
        })
        this.window.on('unmaximize', () => this.send('host:window-unmaximized'))

        this.window.on('close', event => {
            if (!this.closing) {
                event.preventDefault()
                this.send('host:window-close-request')
                // If the renderer never confirms the close (e.g. it crashed
                // while tearing down a WSL/ConPTY session), don't leave a half
                // dead window holding the single-instance lock. Force the close
                // so window-all-closed → app.quit() actually runs.
                if (this.forceCloseTimer) {
                    clearTimeout(this.forceCloseTimer)
                }
                this.forceCloseTimer = setTimeout(() => {
                    this.forceCloseTimer = null
                    if (!this.closing) {
                        this.closing = true
                        this.window?.close()
                    }
                }, 3000)
                return
            }
            if (this.forceCloseTimer) {
                clearTimeout(this.forceCloseTimer)
                this.forceCloseTimer = null
            }
            this.windowConfig.set('windowBoundaries', this.windowBounds)
            this.windowConfig.set('maximized', this.window.isMaximized())
        })

        this.window.on('closed', () => {
            this.destroy()
        })

        this.window.webContents.on('render-process-gone', (_event, details) => {
            // A crashed/errored renderer (e.g. from a ConPTY teardown crash)
            // must not linger as a blank zombie window that blocks a fresh
            // launch; close it so the app can shut down cleanly.
            if (this.closing || this.isDestroyed()) {
                return
            }
            if (details.reason !== 'clean-exit') {
                this.closing = true
                this.window!.close()
            }
        })

        this.window.on('resize', () => {
            if (!this.window.isMaximized()) {
                this.windowBounds = this.window.getBounds()
            }
        })

        this.window.on('move', () => {
            if (!this.window.isMaximized()) {
                this.windowBounds = this.window.getBounds()
            }
        })

        this.window.on('focus', () => {
            this.application.markFocused(this)
            this.window.flashFrame(false)
            this.send('host:window-focused')
        })

        this.on('ready', () => {
            this.window?.webContents.send('start', {
                config: this.configStore,
                executable: app.getPath('exe'),
                windowID: this.window.id,
                isMainWindow: this.isMainWindow,
                userPluginsPath: this.application.userPluginsPath,
                appVersion: app.getVersion(),
                appPath: app.getAppPath(),
                userDataPath: app.getPath('userData'),
                isMaximized: this.window.isMaximized(),
                shouldUseDarkColors: nativeTheme.shouldUseDarkColors,
            })
        })

        this.on('window-minimize', () => {
            this.window?.minimize()
        })

        this.on('window-set-bounds', (_, bounds) => {
            if (!this.window) {
                return
            }
            // setBounds is only ever emitted by the docking service, so defer
            // any in-flight unmaximize that the config change may have started.
            // unmaximize is asynchronous (the window restores, then
            // 'unmaximize' fires); applying bounds before that completes lets
            // the deferred restore smash the docked position back to the old
            // one, leaving the window floating at center.
            if (this.window.isMaximized()) {
                this.window.setMaximizable(false)
                this.window.setMovable(false)
                this.window.once('unmaximize', () => {
                    if (!this.window) {
                        return
                    }
                    this.window.setBounds(bounds)
                    this.syncDockingState()
                })
                this.window.unmaximize()
            } else {
                this.window.setBounds(bounds)
                this.syncDockingState()
            }
        })

        this.on('window-set-always-on-top', (_, flag) => {
            this.window?.setAlwaysOnTop(flag)
        })

        this.on('window-set-dock-side', (_, side: DockSide) => {
            const valid: DockSide[] = ['off', 'left', 'right', 'top', 'bottom']
            if (!valid.includes(side)) {
                side = 'off'
            }
            this.dockSide = side
            this.syncDockingState()
            this.enableDockedWindowStyles(this.isDockedOnTop())
        })

        this.on('window-set-vibrancy', (_, style) => {
            this.setVibrancy(style)
        })

        this.on('window-set-dark-mode', (_, mode) => {
            this.setDarkMode(mode)
        })

        this.on('window-set-window-controls-color', (_, theme) => {
            if (process.platform === 'win32' && typeof theme?.foreground === 'string') {
                const symbolColor: string = theme.foreground
                this.window?.setTitleBarOverlay(
                    {
                        symbolColor: symbolColor,
                        height: 32,
                    },
                )
            }
        })

        this.on('window-set-title', (_, title) => {
            this.window?.setTitle(title)
        })

        this.on('window-bring-to-front', () => {
            if (this.window?.isMinimized()) {
                this.window.restore()
            }
            this.present()
        })

        this.on('window-close-ack', () => {
            // Renderer is alive and handling the close (e.g. showing a
            // confirmation modal); cancel the crash-recovery force-close timer.
            if (this.forceCloseTimer) {
                clearTimeout(this.forceCloseTimer)
                this.forceCloseTimer = null
            }
        })

        this.on('window-close-cancel', () => {
            if (this.forceCloseTimer) {
                clearTimeout(this.forceCloseTimer)
                this.forceCloseTimer = null
            }
            this.application.cancelQuit()
        })

        this.on('window-close', () => {
            if (this.forceCloseTimer) {
                clearTimeout(this.forceCloseTimer)
                this.forceCloseTimer = null
            }
            this.closing = true
            this.window?.close()
        })

        this.on('window-set-touch-bar', (_, segments, selectedIndex) => {
            if (!this.touchBarControl) {
                return
            }
            this.touchBarControl.segments = segments.map(s => ({
                label: s.label,
                icon: s.hasActivity ? activityIcon : undefined,
            }))
            this.touchBarControl.selectedIndex = selectedIndex
        })

        this.window.webContents.setWindowOpenHandler(() => {
            return { action: 'deny' }
        })

        this.on('window-set-disable-vibrancy-while-dragging', (_event, value) => {
            this.disableVibrancyWhileDragging = value && this.configStore.hacks?.disableVibrancyWhileDragging
        })

        const onBoundsChange = () => {
            if (this.lastVibrancy === 'off' || !this.disableVibrancyWhileDragging) {
                return
            }
            this.setVibrancy('off', false)
            if (this.moveEndedTimeout) {
                clearTimeout(this.moveEndedTimeout)
            }
            this.moveEndedTimeout = setTimeout(() => {
                this.moveEndedTimeout = null
                this.setVibrancy(this.lastVibrancy)
            }, 50)
        }
        this.window.on('move', onBoundsChange)
        this.window.on('resize', onBoundsChange)

        this.on('window-set-traffic-light-position', (_event, x, y) => {
            this.window?.setWindowButtonPosition({ x, y })
        })

        this.on('window-set-progress-bar', (_, value) => {
            this.window?.setProgressBar(value, { mode: value < 0 ? 'none' : 'normal' })
        })

        this.on('window-flash-frame', (_event, flag = true) => {
            if (!this.window) {
                return
            }
            if (!flag) {
                this.window.flashFrame(false)
            } else if (!this.window.isFocused()) {
                this.window.flashFrame(true)
            }
        })

        this.on('window-open-devtools', () => {
            this.window?.webContents.openDevTools({ mode: 'undocked' })
        })

        this.on('window-reload', () => {
            this.window?.reload()
        })

        this.on('window-set-fullscreen', (_event, flag?: boolean) => {
            if (!this.window) {
                return
            }
            this.window.setFullScreen(flag ?? !this.window.isFullScreen())
        })

        this.on('window-toggle-maximize', () => {
            if (!this.window) {
                return
            }
            if (this.window.isMaximized()) {
                this.window.unmaximize()
            } else {
                this.window.maximize()
            }
        })

        this.on('window-set-position', (_event, x: number, y: number) => {
            this.window?.setPosition(Math.round(x), Math.round(y))
        })
    }

    on (event: string, listener: (...args: any[]) => void): void {
        this.listen(event, (e, ...args) => {
            if (!this.window || e.sender !== this.window.webContents) {
                return
            }
            listener(e, ...args)
        })
    }

    private listen (event: string, listener: (event: IpcMainEvent, ...args: any[]) => void): void {
        ipcMain.on(event, listener)
        this.ipcListeners.push({ event, listener })
    }

    private unlisten (event: string, listener: (event: IpcMainEvent, ...args: any[]) => void): void {
        ipcMain.removeListener(event, listener)
        this.ipcListeners = this.ipcListeners.filter(x => x.listener !== listener)
    }

    private destroy () {
        if (this.moveEndedTimeout) {
            clearTimeout(this.moveEndedTimeout)
            this.moveEndedTimeout = null
        }
        if (this.forceCloseTimer) {
            clearTimeout(this.forceCloseTimer)
            this.forceCloseTimer = null
        }
        for (const { event, listener } of this.ipcListeners) {
            ipcMain.removeListener(event, listener)
        }
        this.ipcListeners = []
        this.window = null
        this.resolveReady?.()
        this.closed.next()
        this.visible.complete()
        this.closed.complete()
    }
}
