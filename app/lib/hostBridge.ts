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
            event.returnValue = app.getPath(name)
        })

        ipcMain.on('app:get-app-path', event => {
            event.returnValue = app.getAppPath()
        })

        ipcMain.on('app:quit', () => {
            app.quit()
        })

        ipcMain.on('app:exit', (_event, code = 0) => {
            app.exit(code)
        })

        ipcMain.on('app:relaunch', (_event, options) => {
            app.relaunch(options)
        })

        ipcMain.on('app:set-jump-list', (_event, categories) => {
            if (process.platform === 'win32') {
                app.setJumpList(categories)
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
            const win = BrowserWindow.fromWebContents(event.sender)
            event.returnValue = (win && !win.isDestroyed() ? dialog.showOpenDialogSync(win, options) : dialog.showOpenDialogSync(options)) ?? null
        })

        ipcMain.on('menu:popup', (event, template: SerializedMenuItem[], menuToken: string) => {
            const sender = event.sender
            const win = BrowserWindow.fromWebContents(sender)
            const menu = Menu.buildFromTemplate(hydrateMenuTemplate(template, sender))
            menu.popup({
                window: win && !win.isDestroyed() ? win : undefined,
                callback: () => {
                    if (!sender.isDestroyed()) {
                        sender.send('menu:closed', menuToken)
                    }
                },
            })
        })

        ipcMain.on('menu:set-application-menu', (event, template: SerializedMenuItem[]) => {
            Menu.setApplicationMenu(Menu.buildFromTemplate(hydrateMenuTemplate(template, event.sender)))
        })

        ipcMain.on('menu:set-dock-menu', (event, template: SerializedMenuItem[]) => {
            if (process.platform === 'darwin') {
                app.dock?.setMenu(Menu.buildFromTemplate(hydrateMenuTemplate(template, event.sender)))
            }
        })

        ipcMain.on('screen:get-primary-display', event => {
            event.returnValue = screen.getPrimaryDisplay()
        })

        ipcMain.on('screen:get-all-displays', event => {
            event.returnValue = screen.getAllDisplays()
        })

        ipcMain.on('screen:get-display-matching', (event, rect) => {
            event.returnValue = screen.getDisplayMatching(rect)
        })

        ipcMain.on('screen:get-display-nearest-point', (event, point) => {
            event.returnValue = screen.getDisplayNearestPoint(point)
        })

        ipcMain.on('native-theme:should-use-dark-colors', event => {
            event.returnValue = nativeTheme.shouldUseDarkColors
        })

        nativeTheme.on('updated', () => {
            this.app.broadcast('host:native-theme-updated', nativeTheme.shouldUseDarkColors)
        })

        ipcMain.on('power-save-blocker:start', (event, type) => {
            const id = powerSaveBlocker.start(type)
            let set = this.powerSaveBlockers.get(event.sender.id)
            if (!set) {
                set = new Set<number>()
                this.powerSaveBlockers.set(event.sender.id, set)
            }
            set.add(id)
            event.returnValue = id
        })

        ipcMain.on('power-save-blocker:stop', (event, id: number) => {
            this.powerSaveBlockers.get(event.sender.id)?.delete(id)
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

        ipcMain.on('window:start-drag', (event, file: string, iconDataUrl: string) => {
            if (!event.sender.isDestroyed()) {
                event.sender.startDrag({
                    file,
                    icon: nativeImage.createFromDataURL(iconDataUrl),
                })
            }
        })
    }

    windowClosed (webContentsId: number): void {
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
        for (const webContentsId of [...this.powerSaveBlockers.keys()]) {
            this.windowClosed(webContentsId)
        }
    }
}
