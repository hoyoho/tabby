import * as tmp from 'tmp-promise'
import * as fs from 'fs'
import * as path from 'path'
import { posix as posixPath } from 'path'
import { Subject, Subscription, debounceTime, concatMap, from, EMPTY } from 'rxjs'
import { Injectable } from '@angular/core'
import { MenuItemOptions, NotificationsService, TranslateService } from 'tabby-core'
import { SFTPFile, SFTPPanelComponent, SFTPContextMenuItemProvider, SFTPSession } from 'tabby-ssh'
import { ElectronPlatformService, resolveInsideBase } from './services/platform.service'

// Extensions that Windows Explorer / ShellExecute executes directly via
// `shell.openPath(...)` even without POSIX execute bits.
const WINDOWS_DANGEROUS_OPEN_PATH_EXTENSIONS = new Set([
    '.exe', '.com', '.bat', '.cmd', '.msi', '.msp', '.msix', '.msixbundle',
    '.appx', '.appxbundle', '.scr', '.pif', '.hta', '.cpl', '.lnk', '.url',
    '.scf', '.chm', '.msc', '.vbs', '.vbe', '.vb', '.js', '.jse', '.wsf',
    '.wsh', '.ws', '.wsc', '.sct', '.shb', '.shs', '.ps1', '.psm1', '.psd1',
    '.py', '.pyw', '.pyz', '.reg', '.inf', '.ins', '.isp', '.hlp', '.ade',
    '.adp', '.bas', '.crt', '.mdb', '.mde', '.pcd', '.settingcontent-ms',
    '.library-ms', '.search-ms', '.diagcab', '.app', '.command', '.action',
    '.workflow', '.terminal', '.tool', '.applescript', '.scpt', '.pkg',
    '.dmg', '.iso', '.img', '.vhd', '.vhdx', '.desktop', '.appimage',
    '.jar', '.jnlp', '.dll', '.ocx', '.sys', '.drv',
])

// On POSIX (macOS/Linux), `chmod 0o600` strips execute bits so plain scripts
// (`.sh`, `.py`, `.js`, `.rb`, `.pl`, `.php`) open safely in the user's text
// editor. Still block OS-executed bundles, installers, launchers, and binaries.
const POSIX_DANGEROUS_OPEN_PATH_EXTENSIONS = new Set([
    '.app', '.command', '.action', '.workflow', '.terminal', '.tool',
    '.applescript', '.scpt', '.pkg', '.dmg', '.iso', '.img', '.vhd', '.vhdx',
    '.desktop', '.appimage', '.jar', '.jnlp', '.exe', '.msi', '.dll', '.so',
    '.dylib',
])

interface SharedEditSFTPEntry {
    sessionPromise: Promise<SFTPSession>
    refCount: number
}

interface ActiveLocalEdit {
    tempPath: string
    stop: () => void
}

export function isDangerousLocalEditExtension (fileName: string, platform: string = process.platform): boolean {
    // Reject NTFS ADS syntax (colons) and trailing spaces/dots that Windows
    // strips on disk creation (e.g. "evil.bat " or "evil.exe.").
    if (!fileName || fileName.includes(':') || /[.\s]+$/.test(fileName)) {
        return true
    }
    const ext = path.extname(fileName).toLowerCase()
    const blocklist = platform === 'win32'
        ? WINDOWS_DANGEROUS_OPEN_PATH_EXTENSIONS
        : POSIX_DANGEROUS_OPEN_PATH_EXTENSIONS
    return blocklist.has(ext)
}

/** @hidden */
@Injectable()
export class EditSFTPContextMenu extends SFTPContextMenuItemProvider {
    weight = 0
    private sharedSftpSessions = new WeakMap<object, SharedEditSFTPEntry>()
    private activeEdits = new WeakMap<object, Map<string, ActiveLocalEdit>>()

    constructor (
        private translate: TranslateService,
        private platform: ElectronPlatformService,
        private notifications: NotificationsService,
    ) {
        super()
    }

    private async acquireSharedSFTP (sshSession: SFTPPanelComponent['session']): Promise<{ sftp: SFTPSession, release: () => Promise<void> }> {
        let entry = this.sharedSftpSessions.get(sshSession)
        if (!entry) {
            const created: SharedEditSFTPEntry = {
                sessionPromise: sshSession.openSFTP(),
                refCount: 0,
            }
            entry = created
            this.sharedSftpSessions.set(sshSession, created)
            void created.sessionPromise.then(sftp => {
                sftp.closed$.subscribe(() => {
                    if (this.sharedSftpSessions.get(sshSession) === created) {
                        this.sharedSftpSessions.delete(sshSession)
                    }
                })
            }, () => {
                if (this.sharedSftpSessions.get(sshSession) === created) {
                    this.sharedSftpSessions.delete(sshSession)
                }
            })
        }
        entry.refCount++
        let sftp: SFTPSession|null = null
        try {
            sftp = await entry.sessionPromise
        } catch (err) {
            entry.refCount = Math.max(0, entry.refCount - 1)
            if (entry.refCount === 0 && this.sharedSftpSessions.get(sshSession) === entry) {
                this.sharedSftpSessions.delete(sshSession)
            }
            throw err
        }
        const activeSftp = sftp
        let released = false
        const boundEntry = entry
        const release = async () => {
            if (released) {
                return
            }
            released = true
            boundEntry.refCount = Math.max(0, boundEntry.refCount - 1)
            if (boundEntry.refCount === 0) {
                if (this.sharedSftpSessions.get(sshSession) === boundEntry) {
                    this.sharedSftpSessions.delete(sshSession)
                }
                await activeSftp.close().catch(() => undefined)
            }
        }
        return { sftp: activeSftp, release }
    }

    async getItems (item: SFTPFile, panel: SFTPPanelComponent): Promise<MenuItemOptions[]> {
        const items: MenuItemOptions[] = [
            {
                click: () => this.platform.setClipboard({
                    text: item.fullPath,
                }),
                label: this.translate.instant('Copy full path'),
            },
        ]
        if (!item.isDirectory) {
            items.push({
                click: () => {
                    void this.edit(item, panel.session).catch(err => {
                        console.error('[sftp] Failed to edit file locally:', err)
                        this.notifications.error(this.translate.instant('Failed to open file for editing: {error}', {
                            error: err instanceof Error ? err.message : String(err),
                        }))
                    })
                },
                label: this.translate.instant('Edit locally'),
            })
        }
        return items
    }

    private async edit (item: SFTPFile, sshSession: SFTPPanelComponent['session']) {
        if (isDangerousLocalEditExtension(item.name)) {
            this.notifications.error(this.translate.instant('Refusing to open executable file "{name}" directly. Download it instead.', { name: item.name }))
            return
        }

        // Reuse a single ref-counted SFTP session per SSH connection across
        // concurrent local edits so editing multiple files does not exhaust
        // OpenSSH's default MaxSessions=10 limit, while staying independent of
        // SFTPPanelComponent's lifecycle when the user clicks back to terminal.
        const { sftp, release: releaseSFTP } = await this.acquireSharedSFTP(sshSession)
        let remotePath = item.fullPath
        let remoteMode = item.mode
        let remoteSize = item.size
        if (item.isSymlink) {
            try {
                const linkTarget = await sftp.readlink(item.fullPath)
                remotePath = posixPath.resolve(posixPath.dirname(item.fullPath), linkTarget)
                const stat = await sftp.stat(remotePath)
                if (stat.isDirectory) {
                    await releaseSFTP()
                    return
                }
                remoteMode = stat.mode
                remoteSize = stat.size
            } catch (err) {
                await releaseSFTP()
                throw err
            }
        }

        // Reuse an active watcher/temp file if this remote path is already
        // open for local editing on the same SSH session.
        let sessionEdits = this.activeEdits.get(sshSession)
        if (!sessionEdits) {
            sessionEdits = new Map()
            this.activeEdits.set(sshSession, sessionEdits)
        }
        const existingEdit = sessionEdits.get(remotePath)
        if (existingEdit && fs.existsSync(existingEdit.tempPath)) {
            await releaseSFTP()
            this.platform.openPath(existingEdit.tempPath)
            return
        }

        const tmpDir = await tmp.dir({ unsafeCleanup: true })
        const tempDir = tmpDir.path
        let cleanedUp = false
        const cleanupTempDir = () => {
            if (cleanedUp) {
                return
            }
            cleanedUp = true
            void tmpDir.cleanup().catch(() => undefined)
        }

        let sftpClosedDuringSetup = false
        const setupClosedSub = sftp.closed$.subscribe(() => {
            sftpClosedDuringSetup = true
        })

        let tempPath = ''
        try {
            tempPath = resolveInsideBase(tempDir, item.name)
            const transfer = await this.platform.startDownload(item.name, remoteMode, remoteSize, tempPath)
            if (!transfer) {
                setupClosedSub.unsubscribe()
                cleanupTempDir()
                await releaseSFTP()
                return
            }
            await sftp.download(remotePath, transfer)
            try {
                fs.chmodSync(tempPath, 0o600)
            } catch { /* best-effort on non-POSIX filesystems */ }
            this.platform.openPath(tempPath)
        } catch (err) {
            setupClosedSub.unsubscribe()
            cleanupTempDir()
            await releaseSFTP()
            throw err
        }

        const events = new Subject<string>()
        let closed = false
        const isClosed = (): boolean => closed
        let watcher: fs.FSWatcher|null = null
        let watchSub: Subscription|null = null
        let watchTimer: ReturnType<typeof setTimeout>|null = null
        let sftpClosedSub: Subscription|null = null
        let sshDestroySub: Subscription|null = null

        const stopWatching = (removeTempDir: boolean) => {
            if (watchTimer) {
                clearTimeout(watchTimer)
                watchTimer = null
            }
            if (watcher) {
                const activeWatcher = watcher
                watcher = null
                try {
                    activeWatcher.close()
                } catch { /* ignore */ }
            }
            watchSub?.unsubscribe()
            watchSub = null
            events.complete()
            if (removeTempDir) {
                if (sessionEdits?.get(remotePath)?.tempPath === tempPath) {
                    sessionEdits.delete(remotePath)
                }
                sftpClosedSub?.unsubscribe()
                sftpClosedSub = null
                sshDestroySub?.unsubscribe()
                sshDestroySub = null
                void releaseSFTP()
                cleanupTempDir()
            }
        }

        const handleSessionEnd = () => {
            closed = true
            stopWatching(true)
        }
        setupClosedSub.unsubscribe()
        sftpClosedSub = sftp.closed$.subscribe(handleSessionEnd)
        sshDestroySub = sshSession.willDestroy$.subscribe(handleSessionEnd)
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!sshSession.open || sftpClosedDuringSetup) {
            handleSessionEnd()
            return
        }
        sessionEdits.set(remotePath, { tempPath, stop: handleSessionEnd })

        const targetName = path.basename(tempPath)
        // skip the first burst of events
        watchTimer = setTimeout(() => {
            watchTimer = null
            if (closed) {
                cleanupTempDir()
                return
            }
            try {
                // Watch the parent temp directory rather than the file inode so
                // editors that perform atomic saves (write temp + rename over
                // target) keep syncing across subsequent saves.
                watcher = fs.watch(tempDir, (_event, filename) => {
                    if (!closed && (!filename || filename === targetName)) {
                        events.next(filename ?? targetName)
                    }
                })
            } catch {
                closed = true
                stopWatching(true)
                return
            }
            watcher.on('error', () => {
                closed = true
                stopWatching(true)
            })
            watcher.on('close', () => {
                watcher = null
                events.complete()
            })
            watchSub = events.pipe(
                debounceTime(1000),
                concatMap(() => {
                    if (isClosed() || !fs.existsSync(tempPath)) {
                        return EMPTY
                    }
                    return from((async () => {
                        try {
                            const upload = await this.platform.startUpload({ multiple: false }, [tempPath])
                            if (!upload.length) {
                                return
                            }
                            if (isClosed()) {
                                upload[0].cancel()
                                return
                            }
                            // SFTPSession.upload() already preserves existingMode & 0o7777.
                            await sftp.upload(remotePath, upload[0])
                        } catch (err) {
                            console.warn('[sftp] Failed to upload locally edited file:', err)
                            this.notifications.error(this.translate.instant('Failed to upload file: {error}', {
                                error: err instanceof Error ? err.message : String(err),
                            }))
                        }
                    })())
                }),
            ).subscribe()
        }, 1000)
    }
}
