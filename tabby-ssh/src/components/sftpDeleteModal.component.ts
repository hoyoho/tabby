import { Component } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { BaseComponent, NotificationsService, TranslateService } from 'tabby-core'
import { SFTPFile, SFTPSession } from '../session/sftp'

/** @hidden */
@Component({
    templateUrl: './sftpDeleteModal.component.pug',
})
export class SFTPDeleteModalComponent extends BaseComponent {
    sftp: SFTPSession
    item: SFTPFile
    progressMessage = ''
    cancelled = false

    constructor (
        private modalInstance: NgbActiveModal,
        private notifications: NotificationsService,
        private translate: TranslateService,
    ) {
        super()
    }

    async ngOnInit (): Promise<void> {
        this.destroyed$.subscribe(() => this.cancel())
        this.sftp.beginBatch()
        try {
            await this.run(this.item)
        } catch (err) {
            if (!this.cancelled) {
                this.notifications.error(this.translate.instant('Failed to delete "{path}": {error}', {
                    path: this.progressMessage || this.item.fullPath,
                    error: err instanceof Error ? err.message : String(err),
                }))
            }
        } finally {
            this.sftp.endBatch()
            this.modalInstance.close()
        }
    }

    cancel (): void {
        this.cancelled = true
        this.modalInstance.close()
    }

    async run (file: SFTPFile): Promise<void> {
        if (this.cancelled) {
            return
        }
        this.progressMessage = file.fullPath

        if (file.isDirectory) {
            for (const child of await this.sftp.readdir(file.fullPath)) {
                await this.run(child)
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                if (this.cancelled) {
                    break
                }
            }
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            if (!this.cancelled) {
                await this.sftp.rmdir(file.fullPath)
            }
        } else {
            await this.sftp.unlink(file.fullPath)
        }
    }
}
