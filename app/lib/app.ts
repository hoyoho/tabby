import { app, ipcMain, Menu, Tray, shell, screen, globalShortcut, MenuItemConstructorOptions, clipboard } from 'electron'
import promiseIpc from 'electron-promise-ipc'
import { spawnSync } from 'child_process'
import { execFile } from 'mz/child_process'
import * as path from 'path'
import * as fs from 'fs'
import { Subject, throttleTime } from 'rxjs'

import { saveConfig, loadConfig } from './config'
import { applyProxy, registerProxyAuthHandler, testProxyConnection } from './proxy'
import { Window, WindowOptions } from './window'
import { pluginManager } from './pluginManager'
import { PTYManager } from './pty'
import { TelnetManager } from './telnet'
import { SSHConnectionManager } from './ssh'
import { SerialManager } from './serial'
import { HostBridge } from './hostBridge'
import { logMainError } from './errors'

export class Application {
    private tray?: Tray
    private ptyManager = new PTYManager()
    private telnetManager = new TelnetManager()
    private sshManager = new SSHConnectionManager()
    private serialManager = new SerialManager()
    private hostBridge = new HostBridge()
    private windows: Window[] = []
    /** Most recently focused window; second-instance CLI args are routed to it. */
    private lastFocusedWindow: Window|null = null
    private cachedPlasmaVersion?: [number, number] | null
    private globalHotkey$ = new Subject<void>()
    private quitRequested = false
    private resourcesDestroyed = false
    userPluginsPath: string

    getWindows (): Window[] { return this.windows }

    markFocused (window: Window): void {
        this.lastFocusedWindow = window
    }

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
    constructor (public configStore: any) {
        registerProxyAuthHandler()
        this.hostBridge.init(this)
        this.ptyManager.init(this)
        this.telnetManager.init(this)
        this.sshManager.init(this)
        this.serialManager.init(this)

        app.on('child-process-gone', (_event, details) => {
            if (details.type === 'GPU' && details.reason !== 'clean-exit') {
                logMainError('GPU process exited', JSON.stringify(details))
            }
        })

        ipcMain.handle('app:save-config', async (event, config) => {
            const senderId = event.sender.id
            await saveConfig(config)
            this.configStore = loadConfig()
            await applyProxy(this.configStore)
            for (const window of this.windows) {
                window.applyConfigChange(this.configStore, senderId)
            }
        })

        ipcMain.on('app:clipboard-read', event => {
            event.returnValue = clipboard.readText()
        })

        ipcMain.on('app:clipboard-write', (_event, content) => {
            clipboard.write(content)
        })

        ipcMain.on('app:register-global-hotkey', (_event, specs) => {
            globalShortcut.unregisterAll()
            if (!this.shouldRegisterGlobalHotkeys() || !Array.isArray(specs)) {
                return
            }
            for (const spec of specs) {
                if (typeof spec !== 'string' || !spec) {
                    continue
                }
                try {
                    globalShortcut.register(spec, () => this.globalHotkey$.next())
                } catch (err) {
                    console.warn(`[hotkey] Failed to register global shortcut "${spec}":`, err)
                }
            }
        })

        this.globalHotkey$.pipe(throttleTime(100)).subscribe(() => {
            this.onGlobalHotkey()
        })

        ;(promiseIpc as any).on('plugin-manager:install', (name, version) => {
            return pluginManager.install(this.userPluginsPath, name, version)
        })

        ;(promiseIpc as any).on('plugin-manager:uninstall', (name) => {
            return pluginManager.uninstall(this.userPluginsPath, name)
        })

        ;(promiseIpc as any).on('proxy:test', () => {
            return testProxyConnection(loadConfig())
        })

        ;(promiseIpc as any).on('get-default-mac-shell', async () => {
            try {
                return (await execFile('/usr/bin/dscl', ['.', '-read', `/Users/${process.env.LOGNAME}`, 'UserShell']))[0].toString().split(' ')[1].trim()
            } catch {
                return '/bin/bash'
            }
        })

        if (process.platform === 'linux') {
            app.commandLine.appendSwitch('no-sandbox')
            if ((this.configStore.appearance?.vibrancy ?? 'off') !== 'off') {
                app.commandLine.appendSwitch('enable-transparent-visuals')
                app.disableHardwareAcceleration()
            }
        }
        if (this.configStore.hacks?.disableGPU) {
            app.commandLine.appendSwitch('disable-gpu')
            app.disableHardwareAcceleration()
        }

        this.userPluginsPath = path.join(
            app.getPath('userData'),
            'plugins',
        )

        if (!fs.existsSync(this.userPluginsPath)) {
            fs.mkdirSync(this.userPluginsPath, { recursive: true })
        }

        app.commandLine.appendSwitch('disable-http-cache')
        app.commandLine.appendSwitch('max-active-webgl-contexts', '9000')

        // Leave adapter selection to the OS unless the user supplies a flag
        for (const flag of Array.isArray(this.configStore.electronFlags) ? this.configStore.electronFlags : []) {
            if (Array.isArray(flag) && typeof flag[0] === 'string' && flag[0]) {
                app.commandLine.appendSwitch(flag[0], flag[1] != null ? String(flag[1]) : undefined)
            }
        }

        app.on('before-quit', () => {
            this.quitRequested = true
        })

        app.on('will-quit', () => {
            this.destroyAllResources()
        })

        app.on('window-all-closed', () => {
            if (this.quitRequested || process.platform !== 'darwin') {
                app.quit()
            }
        })
    }

    destroyAllResources (): void {
        if (this.resourcesDestroyed) {
            return
        }
        this.resourcesDestroyed = true
        this.disableTray()
        this.telnetManager.destroyAll()
        this.sshManager.destroyAll()
        this.serialManager.destroyAll()
        this.ptyManager.destroyAll()
        this.hostBridge.destroyAll()
    }

    cancelQuit (): void {
        this.quitRequested = false
    }

    rebindDockMenu (excludeWebContentsId?: number): void {
        if (process.platform !== 'darwin') {
            return
        }
        const isUsable = (w: Window | null | undefined): w is Window =>
            !!w && !w.isDestroyed() && w.webContents.id !== excludeWebContentsId && !w.webContents.isCrashed()
        const target = isUsable(this.lastFocusedWindow)
            ? this.lastFocusedWindow
            : this.windows.find(w => isUsable(w))
        if (target) {
            target.send('host:refresh-dock-menu')
            return
        }
        this.restoreDefaultDockMenu()
    }

    restoreDefaultDockMenu (): void {
        if (process.platform !== 'darwin') {
            return
        }
        app.dock?.setMenu(Menu.buildFromTemplate([
            {
                label: 'New window',
                click: () => {
                    void this.newWindow()
                },
            },
        ]))
    }

    init (): void {
        void applyProxy(this.configStore)
        screen.on('display-metrics-changed', () => this.broadcast('host:display-metrics-changed'))
        screen.on('display-added', () => this.broadcast('host:displays-changed'))
        screen.on('display-removed', () => this.broadcast('host:displays-changed'))
    }

    async newWindow (options?: WindowOptions): Promise<Window> {
        this.quitRequested = false
        const window = new Window(this, this.configStore, options)
        this.windows.push(window)
        if (this.windows.length === 1) {
            window.makeMain()
        }
        window.visible$.subscribe(() => {
            this.syncTrayState()
        })
        const webContentsId = window.webContents.id
        const cleanupWindowResources = () => {
            this.telnetManager.windowClosed(webContentsId)
            this.sshManager.windowClosed(webContentsId)
            this.serialManager.windowClosed(webContentsId)
            this.ptyManager.windowClosed(webContentsId)
            this.hostBridge.windowClosed(webContentsId)
        }
        // Renderer reload / top-level navigation / crash resets the renderer
        // state without firing BrowserWindow 'closed'; release hosted resources
        // and powerSaveBlockers immediately so they do not leak until close.
        window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
            if (!isInPlace && isMainFrame) {
                cleanupWindowResources()
            }
        })
        window.webContents.on('render-process-gone', () => {
            cleanupWindowResources()
        })
        window.closed$.subscribe(() => {
            this.windows = this.windows.filter(x => x !== window)
            if (this.lastFocusedWindow === window) {
                this.lastFocusedWindow = null
            }
            cleanupWindowResources()
            if (!this.windows.some(x => x.isMainWindow)) {
                this.windows[0]?.makeMain()
                this.windows[0]?.present()
            }
            if (!this.windows.length && process.platform === 'darwin') {
                // Rebind macOS menu actions so they do not target a destroyed WebContents.
                this.setupMenu()
                this.restoreDefaultDockMenu()
            }
            this.syncTrayState()
            this.refreshDockIcon()
        })
        if (process.platform === 'darwin') {
            this.setupMenu()
        }
        await window.ready
        return window
    }

    onGlobalHotkey (): void {
        let isPresent = this.windows.some(x => x.isFocused() && x.isVisible())
        const isDockedOnTop = this.windows.some(x => x.isDockedOnTop())
        if (isDockedOnTop) {
            // if docked and on top, hide even if not focused right now
            isPresent = this.windows.some(x => x.isVisible())
        }

        if (isPresent) {
            for (const window of this.windows) {
                window.hide()
            }
        } else {
            for (const window of this.windows) {
                window.present()
            }
        }
    }

    presentAllWindows (): void {
        for (const window of this.windows) {
            window.present()
        }
    }

    /**
     * macOS: keep the Dock icon in sync with the docked windows. The icon is
     * hidden only while at least one window is docked with "always on top",
     * and shown again as soon as none is — regardless of which window changed.
     */
    refreshDockIcon (): void {
        if (process.platform !== 'darwin') {
            return
        }
        const anyDockedOnTop = this.windows.some(w => !w.isDestroyed() && w.isDockedOnTop())
        try {
            if (anyDockedOnTop) {
                if (app.dock.isVisible()) {
                    app.dock.hide()
                }
            } else if (!app.dock.isVisible()) {
                app.dock.show()
            }
        } catch {
            // Dock may be unavailable (e.g. helper/headless runs)
        }
    }

    broadcast (event: string, ...args: any[]): void {
        for (const window of this.windows) {
            window.send(event, ...args)
        }
    }

    sendToWebContents (webContentsIds: Iterable<number>, event: string, ...args: any[]): void {
        const targets = webContentsIds instanceof Set ? webContentsIds : new Set(webContentsIds)
        if (!targets.size) {
            return
        }
        for (const window of this.windows) {
            if (!window.isDestroyed() && targets.has(window.webContents.id)) {
                window.send(event, ...args)
            }
        }
    }

    enableTray (): void {
        if (!!this.tray || process.platform === 'linux' || (this.configStore.hideTray ?? false) === true) {
            return
        }

        if (process.platform === 'darwin') {
            this.tray = new Tray(`${app.getAppPath()}/assets/tray-darwinTemplate.png`)
            this.tray.setPressedImage(`${app.getAppPath()}/assets/tray-darwinHighlightTemplate.png`)
        } else {
            this.tray = new Tray(`${app.getAppPath()}/assets/tray.png`)
        }

        this.tray.on('click', () => setTimeout(() => this.focus()))

        const contextMenu = Menu.buildFromTemplate([{
            label: 'Show',
            click: () => this.focus(),
        }])

        if (process.platform !== 'darwin') {
            this.tray.setContextMenu(contextMenu)
        }

        this.tray.setToolTip(`Tabby ${app.getVersion()}`)
    }

    disableTray (): void {
        if (process.platform === 'linux') {
            return
        }
        this.tray?.destroy()
        this.tray = null
    }

    private syncTrayState (): void {
        const liveWindows = this.windows.filter(w => !w.isDestroyed())
        const anyVisible = liveWindows.some(w => w.isVisible())
        if (!liveWindows.length || anyVisible) {
            this.disableTray()
        } else {
            this.enableTray()
        }
    }

    hasWindows (): boolean {
        return !!this.windows.length
    }

    private shouldRegisterGlobalHotkeys (): boolean {
        const hotkeyMode = this.configStore.hacks?.globalHotkey
        if (hotkeyMode != null) {
            return Boolean(hotkeyMode)
        }

        if (process.platform !== 'linux' || !this.isWaylandSession() || !this.isPlasmaSession()) {
            return true
        }

        const plasmaVersion = this.getPlasmaVersion()
        return plasmaVersion ? this.compareVersions(plasmaVersion, [6, 6]) >= 0 : false
    }

    private isWaylandSession (): boolean {
        return (process.env.XDG_SESSION_TYPE ?? '').toLowerCase() === 'wayland' || !!process.env.WAYLAND_DISPLAY
    }

    private isPlasmaSession (): boolean {
        const sessionInfo = [
            process.env.XDG_CURRENT_DESKTOP,
            process.env.DESKTOP_SESSION,
            process.env.GDMSESSION,
        ].join(':').toLowerCase()

        return process.env.KDE_FULL_SESSION === 'true' || sessionInfo.includes('kde') || sessionInfo.includes('plasma')
    }

    private getPlasmaVersion (): [number, number] | null {
        if (this.cachedPlasmaVersion !== undefined) {
            return this.cachedPlasmaVersion
        }
        try {
            const result = spawnSync('plasmashell', ['--version'], { encoding: 'utf8' })
            const output = result.stdout + result.stderr
            const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output)
            this.cachedPlasmaVersion = match ? [
                parseInt(match[1], 10),
                parseInt(match[2], 10),
            ] : null
        } catch {
            this.cachedPlasmaVersion = null
        }
        return this.cachedPlasmaVersion ?? null
    }

    private compareVersions (a: [number, number], b: [number, number]): number {
        for (let i = 0; i < 2; i++) {
            if (a[i] !== b[i]) {
                return a[i] - b[i]
            }
        }
        return 0
    }

    focus (): void {
        for (const window of this.windows) {
            window.present()
        }
    }

    async handleSecondInstance (argv: string[], cwd: string): Promise<void> {
        if (!this.windows.length) {
            await this.newWindow()
        }
        this.presentAllWindows()
        // Route CLI commands (e.g. "paste <path>") to the most recently
        // focused window, not the last one created, so the paste lands in the
        // window the user is actually working in.
        const target = this.lastFocusedWindow ?? this.windows.at(-1)
        if (!target) {
            return
        }
        await target.ready
        if (!target.isDestroyed()) {
            target.passCliArguments(argv, cwd, true)
        }
    }

    setupMenu (): void {
        const template: MenuItemConstructorOptions[] = [
            {
                label: 'Application',
                submenu: [
                    { role: 'about', label: 'About Tabby' },
                    { type: 'separator' },
                    {
                        label: 'Preferences',
                        accelerator: 'Cmd+,',
                        click: async () => {
                            if (!this.hasWindows()) {
                                await this.newWindow()
                            }
                            this.windows[0]?.send('host:preferences-menu')
                        },
                    },
                    { type: 'separator' },
                    { role: 'services', submenu: [] },
                    { type: 'separator' },
                    { role: 'hide' },
                    { role: 'hideOthers' },
                    { role: 'unhide' },
                    { type: 'separator' },
                    {
                        label: 'Quit',
                        accelerator: 'Cmd+Q',
                        click: () => {
                            this.quitRequested = true
                            app.quit()
                        },
                    },
                ],
            },
            {
                label: 'Edit',
                submenu: [
                    { role: 'undo' },
                    { role: 'redo' },
                    { type: 'separator' },
                    { role: 'cut' },
                    { role: 'copy' },
                    { role: 'paste' },
                    { role: 'pasteAndMatchStyle' },
                    { role: 'delete' },
                    { role: 'selectAll' },
                ],
            },
            {
                label: 'View',
                submenu: [
                    { role: 'toggleDevTools' },
                    { type: 'separator' },
                    { role: 'togglefullscreen' },
                ],
            },
            {
                role: 'window',
                submenu: [
                    { role: 'minimize' },
                    { role: 'zoom' },
                    { type: 'separator' },
                    { role: 'front' },
                ],
            },
            {
                role: 'help',
                submenu: [
                    {
                        label: 'Website',
                        click () {
                            shell.openExternal('https://github.com/hoyoho/tabby')
                        },
                    },
                ],
            },
        ]

        if (process.env.TABBY_DEV) {
            template[2].submenu['unshift']({ role: 'reload' })
        }

        Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }
}
