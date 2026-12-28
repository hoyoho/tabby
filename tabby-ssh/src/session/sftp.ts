import { ipcRenderer } from 'electron'
import { Subject, Observable } from 'rxjs'
import * as crypto from 'crypto'
import { posix as posixPath } from 'path'
import { FileDownload, FileUpload } from 'tabby-core'
import { SSHSession } from './ssh'

// Mirrors russh's SFTP open flags — the file opens happen in the main
// process, the renderer only needs the numeric values.
export const OPEN_READ = 1
export const OPEN_WRITE = 2
export const OPEN_CREATE = 8
export const OPEN_TRUNCATE = 16

export interface SFTPFile {
    name: string
    fullPath: string
    isDirectory: boolean
    isSymlink: boolean
    mode: number
    size: number
    modified: Date
}

interface SFTPEntryMetadata {
    name: string
    isDirectory: boolean
    isSymlink: boolean
    mode: number
    size: number
    mtime: number
}

export class SFTPFileHandle {
    constructor (
        private connId: string,
        private sftpId: string,
        public id: string,
    ) { }

    async read (): Promise<Uint8Array> {
        return ipcRenderer.invoke('ssh:sftp-handle-read', this.connId, this.sftpId, this.id)
    }

    async write (chunk: Uint8Array): Promise<void> {
        await ipcRenderer.invoke('ssh:sftp-handle-write', this.connId, this.sftpId, this.id, chunk)
    }

    async close (): Promise<void> {
        await ipcRenderer.invoke('ssh:sftp-handle-close', this.connId, this.sftpId, this.id)
    }
}

/**
 * Proxy over a main-process SFTP context. All operations round-trip through
 * IPC; chunked transfers reuse the same 256K block size as before.
 */
export class SFTPSession {
    get closed$ (): Observable<void> { return this.closed }
    private closed = new Subject<void>()
    private connId: string|null
    private sftpId: string|null = null
    private unsubscribeClosed: (() => void)|null = null
    private activeTransfers = 0
    private closeRequested = false

    constructor (private ssh: SSHSession) {
        this.connId = ssh.getID()
    }

    /** Must be awaited once before any operation; returns this for chaining. */
    async init (): Promise<this> {
        this.sftpId = await this.ssh.createSFTPId()
        this.unsubscribeClosed = this.ssh.subscribeSFTPClosed(this.sftpId, () => {
            this.finishClosed()
        })
        return this
    }

    /**
     * Holds the SFTP context open across multi-step operations (folder upload,
     * download, or recursive delete) so closing the SFTP panel between files
     * does not abort subsequent files in the batch.
     */
    beginBatch (): void {
        this.activeTransfers++
    }

    endBatch (): void {
        this.activeTransfers = Math.max(0, this.activeTransfers - 1)
        if (this.activeTransfers === 0 && this.closeRequested) {
            void this.performClose()
        }
    }

    /**
     * Releases this renderer's SFTP context; the SSH connection stays alive.
     * If an upload or download is currently in flight (e.g. user clicked back
     * into the terminal and hid the SFTP panel), defer closing until active
     * transfers finish so files are not aborted mid-flight with stray temp files.
     */
    async close (): Promise<void> {
        if (this.activeTransfers > 0) {
            this.closeRequested = true
            return
        }
        await this.performClose()
    }

    private async performClose (): Promise<void> {
        if (!this.connId || !this.sftpId) {
            return
        }
        const connId = this.connId
        const sftpId = this.sftpId
        this.finishClosed()
        await ipcRenderer.invoke('ssh:sftp-close', connId, sftpId).catch(() => undefined)
    }

    private finishClosed (): void {
        this.unsubscribeClosed?.()
        this.unsubscribeClosed = null
        this.sftpId = null
        this.connId = null
        if (!this.closed.isStopped) {
            this.closed.next()
            this.closed.complete()
        }
    }

    static async create (ssh: SSHSession): Promise<SFTPSession> {
        const session = new SFTPSession(ssh)
        await session.init()
        return session
    }

    private async op (name: string, ...args: any[]): Promise<any> {
        if (!this.connId || !this.sftpId) {
            throw new Error('SFTP session is closed')
        }
        return ipcRenderer.invoke('ssh:sftp-op', this.connId, this.sftpId, name, args)
    }

    async readdir (p: string): Promise<SFTPFile[]> {
        const entries: SFTPEntryMetadata[] = await this.op('readdir', p)
        return entries.map(entry => ({
            fullPath: posixPath.join(p, entry.name),
            name: entry.name,
            isDirectory: entry.isDirectory,
            isSymlink: entry.isSymlink,
            mode: entry.mode,
            size: entry.size,
            modified: new Date(entry.mtime * 1000),
        }))
    }

    async readlink (p: string): Promise<string> {
        return this.op('readlink', p)
    }

    async stat (p: string): Promise<SFTPFile> {
        const stats: SFTPEntryMetadata = await this.op('stat', p)
        return {
            name: posixPath.basename(p),
            fullPath: p,
            isDirectory: stats.isDirectory,
            isSymlink: stats.isSymlink,
            mode: stats.mode,
            size: stats.size,
            modified: new Date(stats.mtime * 1000),
        }
    }

    async open (p: string, mode: number): Promise<SFTPFileHandle> {
        const connId = this.connId
        const sftpId = this.sftpId
        if (!connId || !sftpId) {
            throw new Error('SFTP session is closed')
        }
        const handleId: string = await this.op('open', p, mode)
        if (!this.connId || !this.sftpId) {
            void ipcRenderer.invoke('ssh:sftp-handle-close', connId, sftpId, handleId).catch(() => undefined)
            throw new Error('SFTP session is closed')
        }
        return new SFTPFileHandle(connId, sftpId, handleId)
    }

    async rmdir (p: string): Promise<void> {
        await this.op('rmdir', p)
    }

    async mkdir (p: string): Promise<void> {
        await this.op('mkdir', p)
    }

    async rename (oldPath: string, newPath: string): Promise<void> {
        await this.op('rename', oldPath, newPath)
    }

    async unlink (p: string): Promise<void> {
        await this.op('unlink', p)
    }

    async chmod (p: string, mode: string|number): Promise<void> {
        await this.op('chmod', p, mode)
    }

    async upload (path: string, transfer: FileUpload): Promise<void> {
        this.activeTransfers++
        const suffix = crypto.randomBytes(8).toString('hex')
        const tempPath = `${path}.tabby-upload-${suffix}`
        const backupPath = `${path}.tabby-backup-${suffix}`
        try {
            const existingStat = await this.stat(path).catch(() => null)
            if (existingStat?.isDirectory) {
                throw new Error(`Cannot overwrite directory "${path}" with a file`)
            }
            const existingMode = existingStat ? existingStat.mode & 0o7777 : null
            try {
                const handle = await this.open(tempPath, OPEN_WRITE | OPEN_CREATE | OPEN_TRUNCATE)
                // Restrict temp file permissions to 0600 while writing so
                // sensitive bytes are not world-readable mid-upload and a
                // read-only existingMode (e.g. 0444) cannot break writes.
                await this.chmod(tempPath, 0o600).catch(() => null)
                let closed = false
                try {
                    while (true) {
                        if (transfer.isCancelled()) {
                            throw new Error('Upload cancelled')
                        }
                        const chunk = await transfer.read()
                        if (transfer.isCancelled()) {
                            throw new Error('Upload cancelled')
                        }
                        if (!chunk.length) {
                            break
                        }
                        await handle.write(chunk)
                    }
                    // Confirm the server flushed and closed the handle before
                    // replacing the destination; a close error must abort upload.
                    await handle.close()
                    closed = true
                } finally {
                    if (!closed) {
                        await handle.close().catch(() => null)
                    }
                }
                // Restore original permissions when overwriting an existing
                // file, or apply a standard non-executable file mode (preserving
                // local mode bits if available) for brand-new uploads.
                const localMode = typeof transfer.getMode === 'function' ? transfer.getMode() & 0o777 : 0
                const finalMode = existingMode ?? (localMode || 0o644)
                await this.chmod(tempPath, finalMode).catch(() => null)
                try {
                    // Prefer atomic overwrite when the SFTP server supports it.
                    await this.rename(tempPath, path)
                } catch {
                    // Fallback for SFTP v3 servers that reject rename onto an
                    // existing target: move the original aside so we can restore
                    // it if the final rename fails.
                    let backedUp = false
                    try {
                        await this.rename(path, backupPath)
                        backedUp = true
                    } catch {
                        // Target may not exist; let the final rename report any real error.
                    }
                    try {
                        await this.rename(tempPath, path)
                    } catch (renameErr) {
                        if (backedUp) {
                            await this.rename(backupPath, path).catch(() => null)
                        }
                        throw renameErr
                    }
                    if (backedUp) {
                        await this.unlink(backupPath).catch(() => null)
                    }
                }
            } catch (e) {
                transfer.setStatus(e instanceof Error ? e.message : String(e))
                transfer.cancel()
                await this.unlink(tempPath).catch(() => null)
                throw e
            }
            transfer.close()
        } finally {
            this.activeTransfers--
            if (this.activeTransfers === 0 && this.closeRequested) {
                void this.performClose()
            }
        }
    }

    async download (path: string, transfer: FileDownload): Promise<void> {
        this.activeTransfers++
        let handle: SFTPFileHandle|null = null
        try {
            handle = await this.open(path, OPEN_READ)
            while (true) {
                if (transfer.isCancelled()) {
                    throw new Error('Download cancelled')
                }
                const chunk = await handle.read()
                if (transfer.isCancelled()) {
                    throw new Error('Download cancelled')
                }
                if (!chunk.length) {
                    break
                }
                await transfer.write(chunk)
            }
            transfer.close()
        } catch (e) {
            transfer.setStatus(e instanceof Error ? e.message : String(e))
            transfer.cancel()
            throw e
        } finally {
            if (handle) {
                await handle.close().catch(() => undefined)
            }
            this.activeTransfers--
            if (this.activeTransfers === 0 && this.closeRequested) {
                void this.performClose()
            }
        }
    }
}
