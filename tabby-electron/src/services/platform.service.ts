import * as path from 'path'
import * as fs from 'fs/promises'
import * as fsSync from 'fs'
import * as os from 'os'
import promiseIpc, { RendererProcessType } from 'electron-promise-ipc'
import { execFile } from 'mz/child_process'
import { Injectable, NgZone } from '@angular/core'
import { PlatformService, ClipboardContent, Platform, MenuItemOptions, MessageBoxOptions, MessageBoxResult, DirectoryUpload, FileUpload, FileDownload, DirectoryDownload, FileUploadOptions, ProxyTestResult, wrapPromise, TranslateService, FileTransfer, PlatformTheme } from 'tabby-core'
import { ElectronService } from '../services/electron.service'
import { ShellIntegrationService } from './shellIntegration.service'
import { ElectronHostAppService } from './hostApp.service'
import { configPath } from '../../../app/lib/config'
const fontManager = require('fontmanager-redux') // eslint-disable-line

/* eslint-disable block-scoped-var */

try {
    // eslint-disable-next-line no-var
    var wnr = require('windows-native-registry')
} catch { }

/**
 * Resolve `relativePath` against `basePath` and ensure the result stays inside `basePath`.
 */
export function resolveInsideBase (basePath: string, relativePath: string, allowBase = false): string {
    const base = path.resolve(basePath)
    const target = path.resolve(base, relativePath)
    const rel = path.relative(base, target)
    if (!allowBase && rel === '' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
        throw new Error(`Refusing access outside the target directory: ${relativePath}`)
    }
    return target
}

@Injectable({ providedIn: 'root' })
export class ElectronPlatformService extends PlatformService {
    private safeExternalSchemes = new Set(['http', 'https', 'ftp', 'mailto'])
    private configPath: string

    constructor (
        private hostApp: ElectronHostAppService,
        private electron: ElectronService,
        private zone: NgZone,
        private shellIntegration: ShellIntegrationService,
        private translate: TranslateService,
    ) {
        super()
        this.configPath = configPath

        electron.ipcRenderer.on('host:display-metrics-changed', () => {
            this.zone.run(() => this.displayMetricsChanged.next())
        })

        electron.nativeTheme.updated$.subscribe(() => {
            this.zone.run(() => this.themeChanged.next(this.getTheme()))
        })
    }

    async getAllFiles (dir: string, root: DirectoryUpload, visited = new Set<string>()): Promise<DirectoryUpload> {
        let canonicalDir = path.resolve(dir)
        try {
            canonicalDir = await fs.realpath(dir)
        } catch { /* fall back to resolved path */ }
        if (visited.has(canonicalDir)) {
            return root
        }
        visited.add(canonicalDir)
        try {
            const items = await fs.readdir(dir, { withFileTypes: true })
            for (const item of items) {
                const fullPath = path.join(dir, item.name)
                let isDir = item.isDirectory()
                let isFile = item.isFile()
                if (item.isSymbolicLink()) {
                    try {
                        const stat = await fs.stat(fullPath)
                        isDir = stat.isDirectory()
                        isFile = stat.isFile()
                    } catch {
                        // Skip broken or unreadable symlinks instead of failing the upload.
                        continue
                    }
                }
                if (isDir) {
                    root.pushChildren(await this.getAllFiles(fullPath, new DirectoryUpload(item.name), visited))
                } else if (isFile) {
                    const file = new ElectronFileUpload(fullPath, this.electron)
                    root.pushChildren(file)
                    await wrapPromise(this.zone, file.open())
                    this.fileTransferStarted.next(file)
                }
            }
        } finally {
            visited.delete(canonicalDir)
        }
        return root
    }

    readClipboard (): string {
        return this.electron.ipcRenderer.sendSync('app:clipboard-read')
    }

    setClipboard (content: ClipboardContent): void {
        this.electron.ipcRenderer.send('app:clipboard-write', content)
    }

    async installPlugin (name: string, version: string): Promise<void> {
        await (promiseIpc as RendererProcessType).send('plugin-manager:install', name, version)
    }

    async uninstallPlugin (name: string): Promise<void> {
        await (promiseIpc as RendererProcessType).send('plugin-manager:uninstall', name)
    }

    async testProxyConnection (): Promise<ProxyTestResult> {
        return (promiseIpc as RendererProcessType).send('proxy:test') as Promise<ProxyTestResult>
    }

    getWinSCPPath (): string|null {
        if (typeof wnr === 'undefined' || !wnr?.getRegistryKey) {
            return null
        }
        const key = wnr.getRegistryKey(wnr.HK.CR, 'WinSCP.Url\\DefaultIcon')
        if (key?.['']) {
            let detectedPath = key[''].value?.split(',')[0]?.trim()
            if (detectedPath) {
                detectedPath = detectedPath.replace(/^"|"$/g, '')
            }
            return detectedPath || null
        }
        return null
    }

    async exec (app: string, argv: string[]): Promise<void> {
        await execFile(app, argv)
    }

    isShellIntegrationSupported (): boolean {
        return this.hostApp.platform !== Platform.Linux
    }

    async isShellIntegrationInstalled (): Promise<boolean> {
        return this.shellIntegration.isInstalled()
    }

    async installShellIntegration (): Promise<void> {
        await this.shellIntegration.install()
    }

    async uninstallShellIntegration (): Promise<void> {
        await this.shellIntegration.remove()
    }

    async loadConfig (): Promise<string> {
        if (fsSync.existsSync(this.configPath)) {
            return fs.readFile(this.configPath, 'utf8')
        } else {
            return ''
        }
    }

    async saveConfig (content: string): Promise<void> {
        await this.hostApp.saveConfig(content)
    }

    getConfigPath (): string|null {
        return this.configPath
    }

    showItemInFolder (p: string): void {
        this.electron.shell.showItemInFolder(p)
    }

    async openExternal (url: string): Promise<void> {
        const scheme = this.getExternalScheme(url)
        if (!scheme) {
            return
        }
        if (this.safeExternalSchemes.has(scheme)) {
            await this.electron.shell.openExternal(url)
        } else {
            await this.confirmAndOpenExternal(url, scheme)
        }
    }

    private getExternalScheme (url: string): string | null {
        try {
            const protocol = new URL(url.trim()).protocol
            return protocol ? protocol.replace(':', '').toLowerCase() : null
        } catch {
            return null
        }
    }

    private async confirmAndOpenExternal (url: string, scheme: string): Promise<void> {
        const result = await this.electron.dialog.showMessageBox(
            {
                type: 'warning',
                message: this.translate.instant(`Open this app-specific "${scheme}" URI?`),
                detail: url,
                buttons: [
                    this.translate.instant('Open'),
                    this.translate.instant('Cancel'),
                ],
                defaultId: 1,
                cancelId: 1,
            },
        )

        if (result.response === 0) {
            await this.electron.shell.openExternal(url)
        }
    }

    openPath (p: string): void {
        this.electron.shell.openPath(p)
    }

    getOSRelease (): string {
        return os.release()
    }

    getAppVersion (): string {
        return this.electron.app.getVersion()
    }

    async listFonts (): Promise<string[]> {
        if (this.hostApp.platform === Platform.Windows || this.hostApp.platform === Platform.macOS) {
            let fonts = await new Promise<any[]>(resolve => fontManager.getAvailableFonts(resolve))
            fonts = fonts.map(x => x.family.trim())
            return fonts
        }
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.hostApp.platform === Platform.Linux) {
            const stdout = (await execFile('fc-list', [':spacing=mono']))[0]
            const fonts = stdout.toString()
                .split('\n')
                .map(x => {
                    const parts = x.split(':')
                    return parts.length > 1 ? parts[1].split(',')[0].trim() : ''
                })
                .filter(Boolean)
            fonts.sort()
            return fonts
        }
        return []
    }

    popupContextMenu (menu: MenuItemOptions[], _event?: MouseEvent): void {
        this.electron.popupContextMenu(menu.map(item => this.rewrapMenuItemOptions(item)))
    }

    rewrapMenuItemOptions (menu: MenuItemOptions): MenuItemOptions {
        return {
            ...menu,
            click: () => {
                this.zone.run(() => {
                    menu.click?.()
                })
            },
            submenu: menu.submenu ? menu.submenu.map(x => this.rewrapMenuItemOptions(x)) : undefined,
        }
    }

    async showMessageBox (options: MessageBoxOptions): Promise<MessageBoxResult> {
        return this.electron.dialog.showMessageBox(options)
    }

    quit (): void {
        this.electron.app.exit(0)
    }

    async startUpload (options?: FileUploadOptions, paths?: string[]): Promise<FileUpload[]> {
        options ??= { multiple: false }

        const properties: any[] = ['openFile', 'treatPackageAsDirectory']
        if (options.multiple) {
            properties.push('multiSelections')
        }

        if (!paths) {
            const result = await this.electron.dialog.showOpenDialog(
                {
                    buttonLabel: this.translate.instant('Select'),
                    properties,
                },
            )
            if (result.canceled) {
                return []
            }
            paths = result.filePaths
        }

        return Promise.all(paths.map(async p => {
            const transfer = new ElectronFileUpload(p, this.electron)
            await wrapPromise(this.zone, transfer.open())
            this.fileTransferStarted.next(transfer)
            return transfer
        }))
    }

    async startUploadDirectory (paths?: string[]): Promise<DirectoryUpload> {
        const properties: any[] = ['treatPackageAsDirectory', 'openDirectory']

        if (!paths) {
            const result = await this.electron.dialog.showOpenDialog(
                {
                    buttonLabel: this.translate.instant('Select'),
                    properties,
                },
            )
            if (result.canceled) {
                return new DirectoryUpload()
            }
            paths = result.filePaths
        }

        if (!paths.length) {
            return new DirectoryUpload()
        }
        const root = new DirectoryUpload()
        root.pushChildren(await this.getAllFiles(paths[0].split(path.sep).join(path.posix.sep), new DirectoryUpload(path.basename(paths[0]))))
        return root
    }

    async startDownload (name: string, mode: number, size: number, filePath?: string): Promise<FileDownload|null> {
        if (!filePath) {
            const result = await this.electron.dialog.showSaveDialog(
                {
                    defaultPath: name,
                },
            )
            if (!result.filePath) {
                return null
            }
            filePath = result.filePath
        }
        const transfer = new ElectronFileDownload(filePath, mode, size, this.electron)
        await wrapPromise(this.zone, transfer.open())
        this.fileTransferStarted.next(transfer)
        return transfer
    }

    async startDownloadDirectory (name: string, estimatedSize?: number): Promise<DirectoryDownload|null> {
        const selectedFolder = await this.pickDirectory(this.translate.instant('Select destination folder for {name}', { name }), this.translate.instant('Download here'))
        if (!selectedFolder) {
            return null
        }

        let downloadPath = resolveInsideBase(selectedFolder, name)
        let counter = 1
        while (fsSync.existsSync(downloadPath)) {
            downloadPath = resolveInsideBase(selectedFolder, `${name} (${counter})`)
            counter++
        }

        const transfer = new ElectronDirectoryDownload(downloadPath, name, estimatedSize ?? 0, this.electron, this.zone)
        await wrapPromise(this.zone, transfer.open())
        this.fileTransferStarted.next(transfer)
        return transfer
    }

    _registerFileTransfer (transfer: FileTransfer): void {
        this.fileTransferStarted.next(transfer)
    }

    setErrorHandler (handler: (_: any) => void): void {
        this.electron.ipcRenderer.on('uncaughtException', (_$event, err) => {
            handler(err)
        })
    }

    async pickDirectory (title?: string, buttonLabel?: string): Promise<string | null> {
        const result = await this.electron.dialog.showOpenDialog(
            {
                title,
                buttonLabel,
                properties: ['openDirectory', 'showHiddenFiles'],
            },
        )
        if (result.canceled || !result.filePaths.length) {
            return null
        }
        return result.filePaths[0]
    }

    async pickImage (): Promise<string | null> {
        const result = await this.electron.dialog.showOpenDialog(
            {
                title: this.translate.instant('Select background image'),
                buttonLabel: this.translate.instant('Select'),
                properties: ['openFile', 'showHiddenFiles'],
                filters: [
                    { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg'] },
                ],
            },
        )
        if (result.canceled || !result.filePaths.length) {
            return null
        }
        return result.filePaths[0]
    }

    getTheme (): PlatformTheme {
        if (this.electron.nativeTheme.shouldUseDarkColors) {
            return 'dark'
        } else {
            return 'light'
        }
    }
}

class ElectronFileUpload extends FileUpload {
    private size = 0
    private mode = 0
    private file: fs.FileHandle|null = null
    private buffer: Uint8Array|null = null
    private powerSaveBlocker: number|null = null
    private closed = false

    constructor (private filePath: string, private electron: ElectronService) {
        super()
    }

    async open (): Promise<void> {
        // Only stat up front; open the FD lazily on first read() so uploading
        // large directory trees never exhausts file descriptors or heap memory.
        const stat = await fs.stat(this.filePath)
        this.size = stat.size
        this.mode = stat.mode
        this.setTotalSize(this.size)
    }

    getName (): string {
        return path.basename(this.filePath)
    }

    getMode (): number {
        return this.mode
    }

    getSize (): number {
        return this.size
    }

    async read (): Promise<Uint8Array> {
        if (this.closed) {
            return new Uint8Array(0)
        }
        if (!this.file) {
            const handle = await fs.open(this.filePath, 'r')
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (this.closed) {
                void handle.close().catch(() => undefined)
                return new Uint8Array(0)
            }
            this.file = handle
            this.buffer = new Uint8Array(256 * 1024)
            this.powerSaveBlocker = this.electron.powerSaveBlocker.start('prevent-app-suspension')
        }
        const handle = this.file
        const buffer = this.buffer!
        const result = await handle.read(buffer, 0, buffer.length, null)
        this.increaseProgress(result.bytesRead)
        if (this.getCompletedBytes() >= this.getSize()) {
            this.setCompleted(true)
        }
        return buffer.slice(0, result.bytesRead)
    }

    close (): void {
        this.closed = true
        if (this.powerSaveBlocker !== null) {
            this.electron.powerSaveBlocker.stop(this.powerSaveBlocker)
            this.powerSaveBlocker = null
        }
        if (this.file) {
            const handle = this.file
            this.file = null
            void handle.close().catch(() => undefined)
        }
        this.buffer = null
    }
}

class ElectronFileDownload extends FileDownload {
    private file: fs.FileHandle|null = null
    private powerSaveBlocker: number|null = null

    constructor (
        private filePath: string,
        private mode: number,
        private size: number,
        private electron: ElectronService,
        private onProgress?: (bytes: number) => void,
    ) {
        super()
        this.setTotalSize(size)
    }

    async open (): Promise<void> {
        // Strip execute/special bits and ensure owner read/write so remote
        // SFTP metadata cannot drop executable or read-only files locally.
        const baseMode = this.mode || 0o644
        const safeMode = baseMode & 0o644 | 0o600
        this.file = await fs.open(this.filePath, 'w', safeMode)
        this.powerSaveBlocker = this.electron.powerSaveBlocker.start('prevent-app-suspension')
    }

    getName (): string {
        return path.basename(this.filePath)
    }

    getSize (): number {
        return this.size
    }

    async write (buffer: Uint8Array): Promise<void> {
        if (!this.file) {
            throw new Error('Download file handle is not open')
        }
        let pos = 0
        while (pos < buffer.length) {
            const result = await this.file.write(buffer, pos, buffer.length - pos, null)
            this.increaseProgress(result.bytesWritten)
            this.onProgress?.(result.bytesWritten)
            pos += result.bytesWritten
        }
        if (this.getCompletedBytes() >= this.getSize()) {
            this.setCompleted(true)
        }
    }

    close (): void {
        if (this.powerSaveBlocker !== null) {
            this.electron.powerSaveBlocker.stop(this.powerSaveBlocker)
            this.powerSaveBlocker = null
        }
        if (this.file) {
            const handle = this.file
            this.file = null
            void handle.close().catch(() => undefined)
        }
    }
}

class ElectronDirectoryDownload extends DirectoryDownload {
    private powerSaveBlocker: number|null = null
    private activeFiles = new Set<ElectronFileDownload>()

    constructor (
        private basePath: string,
        private name: string,
        estimatedSize: number,
        private electron: ElectronService,
        private zone: NgZone,
    ) {
        super()
        this.setTotalSize(estimatedSize)
    }

    async open (): Promise<void> {
        await fs.mkdir(this.basePath, { recursive: true })
        this.powerSaveBlocker = this.electron.powerSaveBlocker.start('prevent-app-suspension')
    }

    getName (): string {
        return this.name
    }

    getSize (): number {
        return this.getTotalSize()
    }

    async createDirectory (relativePath: string): Promise<void> {
        const fullPath = resolveInsideBase(this.basePath, relativePath, true)
        await fs.mkdir(fullPath, { recursive: true })
    }

    async createFile (relativePath: string, mode: number, size: number): Promise<FileDownload> {
        const fullPath = resolveInsideBase(this.basePath, relativePath)
        await fs.mkdir(path.dirname(fullPath), { recursive: true })

        const fileDownload = new ElectronFileDownload(fullPath, mode, size, this.electron, bytes => {
            this.increaseProgress(bytes)
        })
        await wrapPromise(this.zone, fileDownload.open())
        if (this.isCancelled()) {
            fileDownload.cancel()
            throw new Error('Download cancelled')
        }
        this.activeFiles.add(fileDownload)
        const originalClose = fileDownload.close.bind(fileDownload)
        fileDownload.close = () => {
            this.activeFiles.delete(fileDownload)
            originalClose()
        }
        return fileDownload
    }

    override cancel (): void {
        super.cancel()
        for (const child of [...this.activeFiles]) {
            child.cancel()
        }
        this.activeFiles.clear()
    }

    close (): void {
        if (this.powerSaveBlocker !== null) {
            this.electron.powerSaveBlocker.stop(this.powerSaveBlocker)
            this.powerSaveBlocker = null
        }
    }
}
