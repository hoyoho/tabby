import * as C from 'constants'
import { posix as path } from 'path'
import { Subscription } from 'rxjs'
import { Component, Input, Output, EventEmitter, Inject, Optional, OnDestroy } from '@angular/core'
import { FileUpload, DirectoryUpload, DirectoryDownload, MenuItemOptions, NotificationsService, PlatformService, TranslateService } from 'tabby-core'
import { SFTPSession, SFTPFile } from '../session/sftp'
import { SSHSession } from '../session/ssh'
import { SFTPContextMenuItemProvider } from '../api'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { SFTPCreateDirectoryModalComponent } from './sftpCreateDirectoryModal.component'

interface PathSegment {
    name: string
    path: string
}

@Component({
    selector: 'sftp-panel',
    templateUrl: './sftpPanel.component.pug',
    styleUrls: ['./sftpPanel.component.scss'],
})
export class SFTPPanelComponent implements OnDestroy {
    @Input() session: SSHSession
    @Output() closed = new EventEmitter<void>()
    sftp: SFTPSession
    fileList: SFTPFile[]|null = null
    filteredFileList: SFTPFile[] = []
    @Input() path = '/'
    @Output() pathChange = new EventEmitter<string>()
    pathSegments: PathSegment[] = []
    @Input() cwdDetectionAvailable = false
    private destroyed = false
    private navigateSeq = 0
    private sftpClosedSub?: Subscription
    editingPath: string|null = null
    showFilter = false
    filterText = ''

    constructor (
        private ngbModal: NgbModal,
        private notifications: NotificationsService,
        public platform: PlatformService,
        private translate: TranslateService,
        @Optional() @Inject(SFTPContextMenuItemProvider) protected contextMenuProviders: SFTPContextMenuItemProvider[],
    ) {
        this.contextMenuProviders.sort((a, b) => a.weight - b.weight)
    }

    ngOnDestroy (): void {
        this.destroyed = true
        this.sftpClosedSub?.unsubscribe()
        this.sftpClosedSub = undefined
        // `sftp` is typed non-null but stays undefined if ngOnInit failed.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        void this.sftp?.close()
    }

    async ngOnInit (): Promise<void> {
        try {
            this.sftp = await this.session.openSFTP()
        } catch (error) {
            if (!this.destroyed) {
                this.notifications.error(error.message)
                this.closed.emit()
            }
            return
        }
        if (this.destroyed) {
            void this.sftp.close()
            return
        }
        this.sftpClosedSub = this.sftp.closed$.subscribe(() => {
            if (!this.destroyed) {
                this.closed.emit()
            }
        })
        // `navigate()` reports failures itself and returns rather than throwing,
        // so there is nothing to catch here. A stale starting path (a deleted
        // shell CWD, a path from a previous session) must not leave the panel
        // empty: fall back to the root once.
        await this.navigate(this.path)
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!this.destroyed && this.fileList === null && this.path !== '/') {
            await this.navigate('/')
        }
    }

    async navigate (newPath: string, fallbackOnError = true): Promise<void> {
        const seq = ++this.navigateSeq
        const previousPath = this.path
        this.path = newPath
        this.pathChange.next(this.path)

        this.clearFilter()

        let p = newPath
        this.pathSegments = []
        while (p !== '/' && p !== '.') {
            this.pathSegments.unshift({
                name: path.basename(p),
                path: p,
            })
            const parent = path.dirname(p)
            if (parent === p) {
                break
            }
            p = parent
        }

        this.fileList = null
        this.filteredFileList = []
        let list: SFTPFile[] = []
        try {
            list = await this.sftp.readdir(this.path)
        } catch (error) {
            if (this.destroyed || seq !== this.navigateSeq) {
                return
            }
            this.notifications.error(error.message)
            if (previousPath && previousPath !== this.path && fallbackOnError) {
                void this.navigate(previousPath, false)
            }
            return
        }
        if (this.destroyed || seq !== this.navigateSeq) {
            return
        }

        this.fileList = list
        const dirKey = a => a.isDirectory ? 1 : 0
        this.fileList.sort((a, b) =>
            dirKey(b) - dirKey(a) ||
            a.name.localeCompare(b.name))

        this.updateFilteredList()
    }

    getFileType (fileExtension: string): string {
        const codeExtensions = ['js', 'ts', 'py', 'java', 'cpp', 'h', 'cs', 'html', 'css', 'rb', 'php', 'swift', 'go', 'kt', 'sh', 'json', 'cc', 'c', 'xml']
        const imageExtensions = ['jpg', 'jpeg', 'png', 'gif', 'bmp']
        const pdfExtensions = ['pdf']
        const archiveExtensions = ['zip', 'rar', 'tar', 'gz']
        const wordExtensions = ['doc', 'docx']
        const videoExtensions = ['mp4', 'avi', 'mkv', 'mov']
        const powerpointExtensions = ['ppt', 'pptx']
        const textExtensions = ['txt', 'log']
        const audioExtensions = ['mp3', 'wav', 'flac']
        const excelExtensions = ['xls', 'xlsx']

        const lowerCaseExtension = fileExtension.toLowerCase()

        if (codeExtensions.includes(lowerCaseExtension)) {
            return 'code'
        } else if (imageExtensions.includes(lowerCaseExtension)) {
            return 'image'
        } else if (pdfExtensions.includes(lowerCaseExtension)) {
            return 'pdf'
        } else if (archiveExtensions.includes(lowerCaseExtension)) {
            return 'archive'
        } else if (wordExtensions.includes(lowerCaseExtension)) {
            return 'word'
        } else if (videoExtensions.includes(lowerCaseExtension)) {
            return 'video'
        } else if (powerpointExtensions.includes(lowerCaseExtension)) {
            return 'powerpoint'
        } else if (textExtensions.includes(lowerCaseExtension)) {
            return 'text'
        } else if (audioExtensions.includes(lowerCaseExtension)) {
            return 'audio'
        } else if (excelExtensions.includes(lowerCaseExtension)) {
            return 'excel'
        } else {
            return 'unknown'
        }
    }

    getIcon (item: SFTPFile): string {
        if (item.isDirectory) {
            return 'fas fa-folder text-info'
        }
        if (item.isSymlink) {
            return 'fas fa-link text-warning'
        }
        const fileMatch = /\.([^.]+)$/.exec(item.name)
        const extension = fileMatch ? fileMatch[1] : null
        if (extension !== null) {
            const fileType = this.getFileType(extension)

            switch (fileType) {
                case 'unknown':
                    return 'fas fa-file'
                default:
                    return `fa-solid fa-file-${fileType} `
            }
        }
        return 'fas fa-file'
    }

    goUp (): void {
        this.navigate(path.dirname(this.path))
    }

    async open (item: SFTPFile): Promise<void> {
        if (item.isDirectory) {
            await this.navigate(item.fullPath)
        } else if (item.isSymlink) {
            const stat = await this.resolveSymlinkTarget(item)
            if (!stat) {
                return
            }
            if (stat.isDirectory) {
                await this.navigate(item.fullPath)
            } else {
                await this.download(item.fullPath, stat.mode, stat.size)
            }
        } else {
            await this.download(item.fullPath, item.mode, item.size)
        }
    }

    /** Follows a symlink; notifies (unless silent) and returns null when the
      * link is dangling or its target vanished between listing and resolution. */
    private async resolveSymlinkTarget (item: SFTPFile, silent = false): Promise<{ mode: number, size: number, isDirectory: boolean, targetPath: string }|null> {
        try {
            const targetPath = path.resolve(path.dirname(item.fullPath), await this.sftp.readlink(item.fullPath))
            const stat = await this.sftp.stat(targetPath)
            return { ...stat, targetPath }
        } catch {
            if (!silent) {
                this.notifications.error(this.translate.instant('The target of the link {name} does not exist', { name: item.name }))
            }
            return null
        }
    }

    async downloadItem (item: SFTPFile): Promise<void> {
        if (item.isDirectory) {
            await this.downloadFolder(item)
            return
        }

        if (item.isSymlink) {
            const stat = await this.resolveSymlinkTarget(item)
            if (!stat) {
                return
            }
            if (stat.isDirectory) {
                await this.downloadFolder(item)
                return
            }
            await this.download(item.fullPath, stat.mode, stat.size)
            return
        }

        await this.download(item.fullPath, item.mode, item.size)
    }

    async openCreateDirectoryModal (): Promise<void> {
        const basePath = this.path
        this.sftp.beginBatch()
        try {
            const modal = this.ngbModal.open(SFTPCreateDirectoryModalComponent)
            const directoryName = await modal.result.catch(() => null)
            if (directoryName?.trim()) {
                const targetPath = path.join(basePath, directoryName)
                try {
                    await this.sftp.mkdir(targetPath)
                    if (!this.destroyed) {
                        this.notifications.notice(this.translate.instant('The directory was created successfully'))
                        await this.navigate(targetPath)
                    }
                } catch {
                    if (!this.destroyed) {
                        this.notifications.error(this.translate.instant('The directory could not be created'))
                    }
                }
            }
        } finally {
            this.sftp.endBatch()
        }
    }

    async upload (): Promise<void> {
        const savedPath = this.path
        this.sftp.beginBatch()
        try {
            const transfers = await this.platform.startUpload({ multiple: true })
            await Promise.all(transfers.map(t => this.uploadOne(t, savedPath, false).catch(err => {
                if (!t.isCancelled()) {
                    this.notifications.error(this.translate.instant('Failed to upload file: {error}', { error: err instanceof Error ? err.message : String(err) }))
                }
            })))
            if (transfers.length && !this.destroyed && this.path === savedPath) {
                await this.navigate(this.path)
            }
        } finally {
            this.sftp.endBatch()
        }
    }

    async uploadFolder (): Promise<void> {
        this.sftp.beginBatch()
        try {
            const transfer = await this.platform.startUploadDirectory()
            await this.uploadOneFolder(transfer)
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (msg !== 'Upload cancelled') {
                this.notifications.error(this.translate.instant('Failed to upload folder: {error}', { error: msg }))
            }
        } finally {
            this.sftp.endBatch()
        }
    }

    private cancelDirectoryUpload (transfer: DirectoryUpload): void {
        for (const child of transfer.getChildrens()) {
            if (child instanceof DirectoryUpload) {
                this.cancelDirectoryUpload(child)
            } else if (!child.isComplete() && !child.isCancelled()) {
                child.cancel()
            }
        }
    }

    async uploadOneFolder (transfer: DirectoryUpload, accumPath = '', basePath = this.path): Promise<void> {
        const children = transfer.getChildrens()
        for (let i = 0; i < children.length; i++) {
            const t = children[i]
            try {
                if (t instanceof DirectoryUpload) {
                    try {
                        await this.sftp.mkdir(path.join(basePath, accumPath, t.getName()))
                    } catch {
                        // Intentionally ignoring errors from making duplicate dirs.
                    }
                    await this.uploadOneFolder(t, path.join(accumPath, t.getName()), basePath)
                } else {
                    await this.sftp.upload(path.join(basePath, accumPath, t.getName()), t)
                }
            } catch (err) {
                for (const remaining of children.slice(i + 1)) {
                    if (remaining instanceof DirectoryUpload) {
                        this.cancelDirectoryUpload(remaining)
                    } else if (!remaining.isComplete() && !remaining.isCancelled()) {
                        remaining.cancel()
                    }
                }
                throw err
            }
        }
        if (!accumPath && !this.destroyed && this.path === basePath) {
            await this.navigate(this.path)
        }
    }

    async uploadOne (transfer: FileUpload, basePath = this.path, refresh = true): Promise<void> {
        await this.sftp.upload(path.join(basePath, transfer.getName()), transfer)
        if (refresh && !this.destroyed && this.path === basePath) {
            await this.navigate(this.path)
        }
    }

    async download (itemPath: string, mode: number, size: number): Promise<void> {
        this.sftp.beginBatch()
        try {
            const transfer = await this.platform.startDownload(path.basename(itemPath), mode, size)
            if (!transfer) {
                return
            }
            try {
                await this.sftp.download(itemPath, transfer)
            } catch (error) {
                this.notifications.error(this.translate.instant('Failed to download file: {error}', { error: error instanceof Error ? error.message : String(error) }))
            }
        } finally {
            this.sftp.endBatch()
        }
    }

    async downloadFolder (folder: SFTPFile): Promise<void> {
        this.sftp.beginBatch()
        let transfer: DirectoryDownload|null = null
        let userCancelled = false
        try {
            transfer = await this.platform.startDownloadDirectory(folder.name, 0)
            if (!transfer) {
                return
            }

            // Start background size calculation and download simultaneously
            const sizeCalculationPromise = this.calculateFolderSizeAndUpdate(folder, transfer)
            const downloadPromise = this.downloadFolderRecursive(folder, transfer, '')

            try {
                await Promise.all([sizeCalculationPromise, downloadPromise])
                transfer.setStatus('')
                transfer.setCompleted(true)
            } catch (error) {
                userCancelled = transfer.isCancelled()
                transfer.cancel()
                // Wait for the sibling traversal to observe cancellation and
                // finish any in-flight SFTP RPCs before closing the session.
                await Promise.allSettled([sizeCalculationPromise, downloadPromise])
                throw error
            } finally {
                transfer.close()
            }
        } catch (error) {
            if (!userCancelled) {
                this.notifications.error(this.translate.instant('Failed to download folder: {error}', { error: error instanceof Error ? error.message : String(error) }))
            }
        } finally {
            this.sftp.endBatch()
        }
    }

    private async calculateFolderSizeAndUpdate (
        folder: SFTPFile,
        transfer: DirectoryDownload,
        acc = { total: 0 },
        visited = new Set<string>(),
        canonicalPath = path.resolve(folder.fullPath),
    ): Promise<number> {
        if (transfer.isCancelled() || visited.has(canonicalPath)) {
            return acc.total
        }
        visited.add(canonicalPath)
        const items = await this.sftp.readdir(canonicalPath)
        for (const item of items) {
            if (transfer.isCancelled()) {
                return acc.total
            }
            if (item.isDirectory) {
                await this.calculateFolderSizeAndUpdate(item, transfer, acc, visited, path.resolve(item.fullPath))
            } else if (item.isSymlink) {
                const stat = await this.resolveSymlinkTarget(item, true)
                if (!stat) {
                    continue
                }
                if (stat.isDirectory) {
                    await this.calculateFolderSizeAndUpdate(item, transfer, acc, visited, stat.targetPath)
                } else {
                    acc.total += stat.size
                    transfer.setTotalSize(acc.total)
                }
            } else {
                acc.total += item.size
                transfer.setTotalSize(acc.total)
            }
        }
        return acc.total
    }

    private async downloadFolderRecursive (
        folder: SFTPFile,
        transfer: DirectoryDownload,
        relativePath: string,
        visited = new Set<string>(),
        canonicalPath = path.resolve(folder.fullPath),
    ): Promise<void> {
        if (visited.has(canonicalPath)) {
            return
        }
        visited.add(canonicalPath)
        const items = await this.sftp.readdir(canonicalPath)

        for (const item of items) {
            if (transfer.isCancelled()) {
                throw new Error('Download cancelled')
            }

            const itemRelativePath = relativePath ? `${relativePath}/${item.name}` : item.name

            transfer.setStatus(itemRelativePath)
            if (item.isDirectory) {
                await transfer.createDirectory(itemRelativePath)
                await this.downloadFolderRecursive(item, transfer, itemRelativePath, visited, path.resolve(item.fullPath))
            } else if (item.isSymlink) {
                const stat = await this.resolveSymlinkTarget(item, true)
                if (!stat) {
                    continue
                }
                if (stat.isDirectory) {
                    if (visited.has(stat.targetPath)) {
                        continue
                    }
                    await transfer.createDirectory(itemRelativePath)
                    await this.downloadFolderRecursive(item, transfer, itemRelativePath, visited, stat.targetPath)
                } else {
                    const fileDownload = await transfer.createFile(itemRelativePath, stat.mode, stat.size)
                    await this.sftp.download(stat.targetPath, fileDownload)
                }
            } else {
                const fileDownload = await transfer.createFile(itemRelativePath, item.mode, item.size)
                await this.sftp.download(item.fullPath, fileDownload)
            }
        }
    }

    getModeString (item: SFTPFile): string {
        const s = 'SGdrwxrwxrwx'
        const e = '   ---------'
        const c = [
            0o4000, 0o2000, C.S_IFDIR,
            C.S_IRUSR, C.S_IWUSR, C.S_IXUSR,
            C.S_IRGRP, C.S_IWGRP, C.S_IXGRP,
            C.S_IROTH, C.S_IWOTH, C.S_IXOTH,
        ]
        let result = ''
        for (let i = 0; i < c.length; i++) {
            result += item.mode & c[i] ? s[i] : e[i]
        }
        return result
    }

    async buildContextMenu (item: SFTPFile): Promise<MenuItemOptions[]> {
        let items: MenuItemOptions[] = []
        for (const section of await Promise.all(this.contextMenuProviders.map(x => x.getItems(item, this)))) {
            items.push({ type: 'separator' })
            items = items.concat(section)
        }
        return items.slice(1)
    }

    async showContextMenu (item: SFTPFile, event: MouseEvent): Promise<void> {
        event.preventDefault()
        this.platform.popupContextMenu(await this.buildContextMenu(item), event)
    }

    get shouldShowCWDTip (): boolean {
        return !window.localStorage.sshCWDTipDismissed
    }

    dismissCWDTip (): void {
        window.localStorage.sshCWDTipDismissed = 'true'
    }

    editPath (): void {
        this.editingPath = this.path
    }

    confirmPath (): void {
        if (this.editingPath === null) {
            return
        }
        this.navigate(this.editingPath)
        this.editingPath = null
    }

    close (): void {
        this.closed.emit()
    }

    clearFilter (): void {
        this.showFilter = false
        this.filterText = ''
        this.updateFilteredList()
    }

    onFilterChange (): void {
        this.updateFilteredList()
    }

    private updateFilteredList (): void {
        if (!this.fileList) {
            this.filteredFileList = []
            return
        }

        if (!this.showFilter || this.filterText.trim() === '') {
            this.filteredFileList = this.fileList
            return
        }

        this.filteredFileList = this.fileList.filter(item =>
            item.name.toLowerCase().includes(this.filterText.toLowerCase()),
        )
    }
}
