import { Inject, Injectable, NgZone, OnDestroy, Optional } from '@angular/core'
import type {
    IpcRenderer,
    IpcRendererEvent,
    MessageBoxOptions,
    MessageBoxReturnValue,
    OpenDialogOptions,
    OpenDialogReturnValue,
    Point,
    Rectangle,
    SaveDialogOptions,
    SaveDialogReturnValue,
    Shell,
    Display,
} from 'electron'
import { Observable, Subject } from 'rxjs'
import { BOOTSTRAP_DATA, BootstrapData } from 'tabby-core'
import { SerializableMenuItem, serializeMenuTemplate } from '../menuSerializer'

export interface ElectronAppProxy {
    getVersion: () => string
    getPath: (name: string) => string
    getAppPath: () => string
    quit: () => void
    exit: (code?: number) => void
    relaunch: (options?: { args?: string[], execPath?: string }) => void
    setJumpList: (categories: any[]) => void
    dock: {
        bounce: (type?: 'critical'|'informational') => number
        cancelBounce: (id: number) => void
    }
}

export interface ElectronDialogProxy {
    showOpenDialog: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>
    showOpenDialogSync: (options: OpenDialogOptions) => string[]|undefined
    showSaveDialog: (options: SaveDialogOptions) => Promise<SaveDialogReturnValue>
    showMessageBox: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>
}

export interface ElectronScreenProxy {
    getPrimaryDisplay: () => Display
    getAllDisplays: () => Display[]
    getDisplayMatching: (rect: Rectangle) => Display
    getDisplayNearestPoint: (point: Point) => Display
    getCursorScreenPoint: () => Point
}

export interface ElectronPowerSaveBlockerProxy {
    start: (type: 'prevent-app-suspension'|'prevent-display-sleep') => number
    stop: (id: number) => void
}

export interface ElectronNativeThemeProxy {
    readonly shouldUseDarkColors: boolean
    readonly updated$: Observable<boolean>
}

@Injectable({ providedIn: 'root' })
export class ElectronService implements OnDestroy {
    ipcRenderer: IpcRenderer
    shell: Shell
    app: ElectronAppProxy
    dialog: ElectronDialogProxy
    screen: ElectronScreenProxy
    powerSaveBlocker: ElectronPowerSaveBlockerProxy
    nativeTheme: ElectronNativeThemeProxy

    private nextId = 1
    private menuCallbacks = new Map<string, Map<string, () => void>>()
    private menuCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()
    private nativeThemeUpdated = new Subject<boolean>()
    private cachedShouldUseDarkColors: boolean

    private onMenuClick = (_event: IpcRendererEvent, clickId: string): void => {
        for (const group of this.menuCallbacks.values()) {
            const handler = group.get(clickId)
            if (handler) {
                this.zone.run(() => handler())
                return
            }
        }
    }

    private onMenuClosed = (_event: IpcRendererEvent, menuToken: string): void => {
        // Delay cleanup slightly so a trailing menu:click on the IPC queue still resolves.
        const existing = this.menuCleanupTimers.get(menuToken)
        if (existing) {
            clearTimeout(existing)
        }
        const timer = setTimeout(() => {
            this.menuCleanupTimers.delete(menuToken)
            this.menuCallbacks.delete(menuToken)
        }, 250)
        this.menuCleanupTimers.set(menuToken, timer)
    }

    private onNativeThemeUpdated = (_event: IpcRendererEvent, dark: boolean): void => {
        this.cachedShouldUseDarkColors = dark
        this.zone.run(() => this.nativeThemeUpdated.next(dark))
    }

    constructor (
        private zone: NgZone,
        @Optional() @Inject(BOOTSTRAP_DATA) bootstrapData: BootstrapData|null,
    ) {
        const electron = require('electron')
        this.shell = electron.shell
        this.ipcRenderer = electron.ipcRenderer
        this.cachedShouldUseDarkColors = bootstrapData?.shouldUseDarkColors ?? this.ipcRenderer.sendSync('native-theme:should-use-dark-colors')

        this.ipcRenderer.on('menu:click', this.onMenuClick)
        this.ipcRenderer.on('menu:closed', this.onMenuClosed)
        this.ipcRenderer.on('host:native-theme-updated', this.onNativeThemeUpdated)

        this.app = {
            getVersion: () => bootstrapData?.appVersion ?? this.ipcRenderer.sendSync('app:get-version'),
            getPath: (name: string) => {
                if (name === 'userData' && bootstrapData?.userDataPath) {
                    return bootstrapData.userDataPath
                }
                if (name === 'exe' && bootstrapData?.executable) {
                    return bootstrapData.executable
                }
                return this.ipcRenderer.sendSync('app:get-path', name)
            },
            getAppPath: () => bootstrapData?.appPath ?? this.ipcRenderer.sendSync('app:get-app-path'),
            quit: () => this.ipcRenderer.send('app:quit'),
            exit: (code = 0) => this.ipcRenderer.send('app:exit', code),
            relaunch: options => this.ipcRenderer.send('app:relaunch', options),
            setJumpList: categories => this.ipcRenderer.send('app:set-jump-list', categories),
            dock: {
                bounce: (type = 'informational') => this.ipcRenderer.sendSync('app:dock-bounce', type),
                cancelBounce: (id: number) => this.ipcRenderer.send('app:dock-cancel-bounce', id),
            },
        }

        this.dialog = {
            showOpenDialog: options => this.ipcRenderer.invoke('dialog:show-open', options),
            showOpenDialogSync: options => this.ipcRenderer.sendSync('dialog:show-open-sync', options) ?? undefined,
            showSaveDialog: options => this.ipcRenderer.invoke('dialog:show-save', options),
            showMessageBox: options => this.ipcRenderer.invoke('dialog:show-message-box', options),
        }

        this.screen = {
            getPrimaryDisplay: () => this.ipcRenderer.sendSync('screen:get-primary-display'),
            getAllDisplays: () => this.ipcRenderer.sendSync('screen:get-all-displays'),
            getDisplayMatching: rect => this.ipcRenderer.sendSync('screen:get-display-matching', rect),
            getDisplayNearestPoint: point => this.ipcRenderer.sendSync('screen:get-display-nearest-point', point),
            getCursorScreenPoint: () => this.ipcRenderer.sendSync('app:get-cursor-screen-point') ?? { x: 0, y: 0 },
        }

        this.powerSaveBlocker = {
            start: type => this.ipcRenderer.sendSync('power-save-blocker:start', type),
            stop: id => this.ipcRenderer.send('power-save-blocker:stop', id),
        }

        const getShouldUseDarkColors = (): boolean => this.cachedShouldUseDarkColors
        this.nativeTheme = {
            get shouldUseDarkColors (): boolean {
                return getShouldUseDarkColors()
            },
            updated$: this.nativeThemeUpdated.asObservable(),
        }
    }

    ngOnDestroy (): void {
        this.ipcRenderer.off('menu:click', this.onMenuClick)
        this.ipcRenderer.off('menu:closed', this.onMenuClosed)
        this.ipcRenderer.off('host:native-theme-updated', this.onNativeThemeUpdated)
        for (const timer of this.menuCleanupTimers.values()) {
            clearTimeout(timer)
        }
        this.menuCleanupTimers.clear()
        this.menuCallbacks.clear()
    }

    popupContextMenu (template: SerializableMenuItem[]): void {
        const token = `popup-${this.nextId++}`
        const serialized = this.registerMenuGroup(token, template)
        this.ipcRenderer.send('menu:popup', serialized, token)
    }

    setApplicationMenu (template: SerializableMenuItem[]): void {
        const serialized = this.registerMenuGroup('app-menu', template)
        this.ipcRenderer.send('menu:set-application-menu', serialized)
    }

    setDockMenu (template: SerializableMenuItem[]): void {
        const serialized = this.registerMenuGroup('dock-menu', template)
        this.ipcRenderer.send('menu:set-dock-menu', serialized)
    }

    startDrag (file: string, iconDataUrl: string): void {
        this.ipcRenderer.send('window:start-drag', file, iconDataUrl)
    }

    readShortcutLink (shortcutPath: string): string {
        const response: { ok: boolean, result?: { target?: string }, error?: string } = this.ipcRenderer.sendSync('shell:read-shortcut-link', shortcutPath)
        if (!response.ok) {
            throw new Error(response.error ?? 'Failed to read shortcut link')
        }
        return response.result?.target ?? ''
    }

    private registerMenuGroup (token: string, template: SerializableMenuItem[]) {
        const existingTimer = this.menuCleanupTimers.get(token)
        if (existingTimer) {
            clearTimeout(existingTimer)
            this.menuCleanupTimers.delete(token)
        }
        const group = new Map<string, () => void>()
        this.menuCallbacks.set(token, group)
        return serializeMenuTemplate(template, handler => {
            const clickId = `${token}:${this.nextId++}`
            group.set(clickId, handler)
            return clickId
        })
    }
}
