import { Injectable, Inject, NgZone } from '@angular/core'
import { BootstrapData, BOOTSTRAP_DATA, HostWindowService } from 'tabby-core'
import { ElectronService } from '../services/electron.service'

export interface Bounds {
    x: number
    y: number
    width: number
    height: number
}

interface WindowStateSnapshot {
    isMaximized: boolean
    isFocused: boolean
    isDestroyed: boolean
    bounds: Bounds
    position: [number, number]
    minimumSize: [number, number]
}

@Injectable({ providedIn: 'root' })
export class ElectronHostWindow extends HostWindowService {
    get isFullscreen (): boolean { return this._isFullscreen }

    private _isFullscreen = false
    private _isMaximized = false

    constructor (
        zone: NgZone,
        private electron: ElectronService,
        @Inject(BOOTSTRAP_DATA) private bootstrapData: BootstrapData,
    ) {
        super()
        electron.ipcRenderer.on('host:window-enter-full-screen', () => zone.run(() => {
            this._isFullscreen = true
        }))

        electron.ipcRenderer.on('host:window-leave-full-screen', () => zone.run(() => {
            this._isFullscreen = false
        }))

        electron.ipcRenderer.on('host:window-shown', () => zone.run(() => this.windowShown.next()))

        electron.ipcRenderer.on('host:window-close-request', () => zone.run(() => {
            this.windowCloseRequest.next()
        }))

        electron.ipcRenderer.on('host:window-moved', () => zone.run(() => {
            this.windowMoved.next()
        }))

        electron.ipcRenderer.on('host:window-focused', () => zone.run(() => {
            this.windowFocused.next()
        }))

        electron.ipcRenderer.on('host:became-main-window', () => zone.run(() => {
            this.bootstrapData.isMainWindow = true
        }))

        electron.ipcRenderer.on('host:window-maximized', () => zone.run(() => {
            this._isMaximized = true
        }))

        electron.ipcRenderer.on('host:window-unmaximized', () => zone.run(() => {
            this._isMaximized = false
        }))

        this._isMaximized = bootstrapData.isMaximized
    }

    openDevTools (): void {
        this.electron.ipcRenderer.send('window-open-devtools')
    }

    reload (): void {
        this.electron.ipcRenderer.send('window-reload')
    }

    setTitle (title?: string): void {
        this.electron.ipcRenderer.send('window-set-title', title ?? 'Tabby')
    }

    toggleFullscreen (): void {
        this.electron.ipcRenderer.send('window-set-fullscreen', !this._isFullscreen)
    }

    minimize (): void {
        this.electron.ipcRenderer.send('window-minimize')
    }

    isMaximized (): boolean {
        return this._isMaximized
    }

    toggleMaximize (): void {
        this.electron.ipcRenderer.send('window-toggle-maximize')
    }

    close (): void {
        this.electron.ipcRenderer.send('window-close')
    }

    override ackCloseRequest (): void {
        this.electron.ipcRenderer.send('window-close-ack')
    }

    override cancelCloseRequest (): void {
        this.electron.ipcRenderer.send('window-close-cancel')
    }

    setBounds (bounds: Bounds): void {
        this.electron.ipcRenderer.send('window-set-bounds', bounds)
    }

    setAlwaysOnTop (flag: boolean): void {
        this.electron.ipcRenderer.send('window-set-always-on-top', flag)
    }

    setTrafficLightPosition (x: number, y: number): void {
        this.electron.ipcRenderer.send('window-set-traffic-light-position', x, y)
    }

    setProgressBar (value: number): void {
        this.electron.ipcRenderer.send('window-set-progress-bar', value)
    }

    bringToFront (): void {
        this.electron.ipcRenderer.send('window-bring-to-front')
    }

    flashFrame (flag = true): void {
        this.electron.ipcRenderer.send('window-flash-frame', flag)
    }

    isFocused (): boolean {
        return this.getWindowState()?.isFocused ?? false
    }

    isDestroyed (): boolean {
        return this.getWindowState()?.isDestroyed ?? true
    }

    getBounds (): Bounds|null {
        return this.getWindowState()?.bounds ?? null
    }

    getPosition (): [number, number] {
        return this.getWindowState()?.position ?? [0, 0]
    }

    setPosition (x: number, y: number): void {
        this.electron.ipcRenderer.send('window-set-position', x, y)
    }

    getMinimumSize (): [number, number] {
        return this.getWindowState()?.minimumSize ?? [0, 0]
    }

    private getWindowState (): WindowStateSnapshot|null {
        return this.electron.ipcRenderer.sendSync('window-get-state')
    }
}
