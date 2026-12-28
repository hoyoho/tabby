import {
    app,
    BrowserWindow,
    dialog,
    ipcMain,
    Menu,
    nativeImage,
    nativeTheme,
    powerSaveBlocker,
    screen,
    session,
    shell,
    type MenuItemConstructorOptions,
    type RelaunchOptions,
    type WebContents,
} from 'electron'
import type { Application } from './app'

export interface SerializedMenuItem {
    clickId?: string
    submenu?: SerializedMenuItem[]
    [key: string]: any
}

function hydrateMenuTemplate (items: SerializedMenuItem[], sender: WebContents): MenuItemConstructorOptions[] {
    return items.map(item => {
        const { clickId, submenu, ...rest } = item
        const hydrated: MenuItemConstructorOptions = { ...rest }
        if (clickId) {
            hydrated.click = () => {
                if (!sender.isDestroyed()) {
                    sender.send('menu:click', clickId)
                }
            }
        }
        if (Array.isArray(submenu)) {
            hydrated.submenu = hydrateMenuTemplate(submenu, sender)
        }
        return hydrated
    })
}

/**
 * Main-process IPC bridge replacing `@electron/remote` for renderer services
 * and plugins (app metadata/lifecycle, native dialogs, menus, screen, theme,
 * powerSaveBlocker, shell shortcuts, session listeners, and native drag-out).
 */
export class HostBridge {
    private app!: Application
    private powerSaveBlockers = new Map<number, Set<number>>()
    private appMenuOwnerId: number|null = null
    private dockMenuOwnerId: number|null = null
    private initialized = false

    init (application: Application): void {
        this.app = application
        if (this.initialized) {
            return
        }
        this.initialized = true

        ipcMain.on('app:get-version', event => {
            event.returnValue = app.getVersion()
        })

        ipcMain.on('app:get-path', (event, name) => {
            try {
                event.returnValue = app.getPath(name)
            } catch {
                event.returnValue = ''
            }
        })

        ipcMain.on('app:get-app-path', event => {
            event.returnValue = app.getAppPath()
        })

        ipcMain.on('app:quit', () => {
            app.quit()
        })

        ipcMain.on('app:exit', (_event, code = 0) => {
            // app.exit() bypasses Electron's will-quit event, so tear down
            // main-process sessions and host resources explicitly first.
            this.app.destroyAllResources()
            app.exit(code)
        })

        ipcMain.on('app:relaunch', (_event, options) => {
            const safeOptions: RelaunchOptions = {}
            if (options && typeof options === 'object') {
                if (Array.isArray(options.args)) {
                    safeOptions.args = options.args.map((x: unknown) => String(x))
                }
                if (
                    typeof options.execPath === 'string' &&
                    (options.execPath === process.execPath || options.execPath === process.env.PORTABLE_EXECUTABLE_FILE)
                ) {
                    safeOptions.execPath = options.execPath
                }
            }
            app.relaunch(Object.keys(safeOptions).length ? safeOptions : undefined)
        })

        ipcMain.on('app:set-jump-list', (_event, categories) => {
            if (process.platform === 'win32' && Array.isArray(categories)) {
                try {
                    app.setJumpList(categories)
                } catch { /* ignore blocked/invalid jump list updates */ }
            }
        })

        ipcMain.on('app:dock-bounce', (event, type) => {
            event.returnValue = process.platform === 'darwin' ? app.dock?.bounce(type) ?? -1 : -1
        })

        ipcMain.on('app:dock-cancel-bounce', (_event, id) => {
            if (process.platform === 'darwin') {
                app.dock?.cancelBounce(id)
            }
        })

        ipcMain.handle('dialog:show-open', (event, options) => {
            const win = BrowserWindow.fromWebContents(event.sender)
            return win && !win.isDestroyed() ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)
        })

        ipcMain.handle('dialog:show-save', (event, options) => {
            const win = BrowserWindow.fromWebContents(event.sender)
            return win && !win.isDestroyed() ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options)
        })

        ipcMain.handle('dialog:show-message-box', (event, options) => {
            const win = BrowserWindow.fromWebContents(event.sender)
            return win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options)
        })

        ipcMain.on('dialog:show-open-sync', (event, options) => {
            try {
                const win = BrowserWindow.fromWebContents(event.sender)
                event.returnValue = (win && !win.isDestroyed() ? dialog.showOpenDialogSync(win, options) : dialog.showOpenDialogSync(options)) ?? null
            } catch {
                event.returnValue = null
            }
        })

        ipcMain.on('menu:popup', (event, template: SerializedMenuItem[], menuToken: string) => {
            const sender = event.sender
            const notifyClosed = () => {
                if (!sender.isDestroyed()) {
                    sender.send('menu:closed', menuToken)
                }
            }
            try {
                if (!Array.isArray(template)) {
                    notifyClosed()
                    return
                }
                const win = BrowserWindow.fromWebContents(sender)
                const menu = Menu.buildFromTemplate(hydrateMenuTemplate(template, sender))
                menu.popup({
                    window: win && !win.isDestroyed() ? win : undefined,
                    callback: notifyClosed,
                })
            } catch {
                notifyClosed()
            }
        })

        ipcMain.on('menu:set-application-menu', (event, template: SerializedMenuItem[]) => {
            if (!Array.isArray(template)) {
                return
            }
            try {
                const menu = Menu.buildFromTemplate(hydrateMenuTemplate(template, event.sender))
                Menu.setApplicationMenu(menu)
                this.appMenuOwnerId = event.sender.id
            } catch { /* ignore invalid menu templates */ }
        })

        ipcMain.on('menu:set-dock-menu', (event, template: SerializedMenuItem[]) => {
            if (process.platform !== 'darwin' || !Array.isArray(template)) {
                return
            }
            try {
                const menu = Menu.buildFromTemplate(hydrateMenuTemplate(template, event.sender))
                app.dock?.setMenu(menu)
                this.dockMenuOwnerId = event.sender.id
            } catch { /* ignore invalid dock menu templates */ }
        })

        ipcMain.on('screen:get-primary-display', event => {
            event.returnValue = screen.getPrimaryDisplay()
        })

        ipcMain.on('screen:get-all-displays', event => {
            event.returnValue = screen.getAllDisplays()
        })

        ipcMain.on('screen:get-display-matching', (event, rect) => {
            try {
                event.returnValue = screen.getDisplayMatching(rect)
            } catch {
                event.returnValue = screen.getPrimaryDisplay()
            }
        })

        ipcMain.on('screen:get-display-nearest-point', (event, point) => {
            try {
                event.returnValue = screen.getDisplayNearestPoint(point)
            } catch {
                event.returnValue = screen.getPrimaryDisplay()
            }
        })

        ipcMain.on('native-theme:should-use-dark-colors', event => {
            event.returnValue = nativeTheme.shouldUseDarkColors
        })

        nativeTheme.on('updated', () => {
            this.app.broadcast('host:native-theme-updated', nativeTheme.shouldUseDarkColors)
        })

        ipcMain.on('power-save-blocker:start', (event, type) => {
            try {
                const id = powerSaveBlocker.start(type)
                let set = this.powerSaveBlockers.get(event.sender.id)
                if (!set) {
                    set = new Set<number>()
                    this.powerSaveBlockers.set(event.sender.id, set)
                }
                set.add(id)
                event.returnValue = id
            } catch {
                event.returnValue = -1
            }
        })

        ipcMain.on('power-save-blocker:stop', (event, id: number) => {
            if (!this.powerSaveBlockers.get(event.sender.id)?.delete(id)) {
                return
            }
            try {
                if (powerSaveBlocker.isStarted(id)) {
                    powerSaveBlocker.stop(id)
                }
            } catch { /* ignore */ }
        })

        ipcMain.on('shell:read-shortcut-link', (event, shortcutPath: string) => {
            try {
                event.returnValue = { ok: true, result: shell.readShortcutLink(shortcutPath) }
            } catch (error) {
                event.returnValue = { ok: false, error: error instanceof Error ? error.message : String(error) }
            }
        })

        ipcMain.on('session:has-will-download-listeners', event => {
            event.returnValue = session.defaultSession.listenerCount('will-download') > 0
        })

        ipcMain.on('window-get-state', event => {
            try {
                const win = BrowserWindow.fromWebContents(event.sender)
                if (!win || win.isDestroyed()) {
                    event.returnValue = null
                    return
                }
                event.returnValue = {
                    isMaximized: win.isMaximized(),
                    isFocused: win.isFocused(),
                    isDestroyed: false,
                    bounds: win.getBounds(),
                    position: win.getPosition(),
                    minimumSize: win.getMinimumSize(),
                }
            } catch {
                event.returnValue = null
            }
        })

        ipcMain.on('window:start-drag', (event, file: string, iconDataUrl: string) => {
            if (event.sender.isDestroyed() || typeof file !== 'string' || typeof iconDataUrl !== 'string') {
                return
            }
            try {
                event.sender.startDrag({
                    file,
                    icon: nativeImage.createFromDataURL(iconDataUrl),
                })
            } catch { /* ignore invalid drag payloads */ }
        })
    }

    windowClosed (webContentsId: number): void {
        if (this.appMenuOwnerId === webContentsId) {
            this.appMenuOwnerId = null
            if (process.platform === 'darwin') {
                this.app.setupMenu()
            }
        }
        if (this.dockMenuOwnerId === webContentsId) {
            this.dockMenuOwnerId = null
            if (process.platform === 'darwin') {
                this.app.rebindDockMenu(webContentsId)
            }
        }
        const ids = this.powerSaveBlockers.get(webContentsId)
        if (!ids) {
            return
        }
        this.powerSaveBlockers.delete(webContentsId)
        for (const id of ids) {
            try {
                if (powerSaveBlocker.isStarted(id)) {
                    powerSaveBlocker.stop(id)
                }
            } catch { /* ignore */ }
        }
    }

    destroyAll (): void {
        this.appMenuOwnerId = null
        this.dockMenuOwnerId = null
        for (const ids of this.powerSaveBlockers.values()) {
            for (const id of ids) {
                try {
                    if (powerSaveBlocker.isStarted(id)) {
                        powerSaveBlocker.stop(id)
                    }
                } catch { /* ignore */ }
            }
        }
        this.powerSaveBlockers.clear()
    }
}
