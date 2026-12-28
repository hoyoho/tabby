import * as fs from 'fs/promises'
import * as path from 'path'
import { pathToFileURL } from 'url'
import untildify from 'untildify'
import { Injectable } from '@angular/core'
import { ToastrService } from 'ngx-toastr'
import { PlatformService } from 'tabby-core'
import { BaseTerminalTabComponent } from 'tabby-terminal'

import { LinkHandler } from './api'

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'ftp:', 'mailto:'])
const UNC_PATH_RE = /^[\\/]{2}/

export function isSafeLocalFileURL (url: URL): boolean {
    if (url.protocol !== 'file:' || url.host) {
        return false
    }
    if (url.pathname.startsWith('//') || url.pathname.includes('\\')) {
        return false
    }
    try {
        const decoded = decodeURIComponent(url.pathname)
        if (decoded.startsWith('//') || decoded.includes('\\')) {
            return false
        }
    } catch {
        return false
    }
    return true
}

export function isAllowedExternalURL (uri: string): boolean {
    const trimmed = uri.trim()
    const normalized = /^www\./i.test(trimmed) ? `http://${trimmed}` : trimmed
    try {
        const url = new URL(normalized)
        if (SAFE_URL_PROTOCOLS.has(url.protocol)) {
            return true
        }
        // Only allow local file: URLs (no remote host or UNC share).
        return isSafeLocalFileURL(url)
    } catch {
        return false
    }
}

export function isUNCPath (p: string): boolean {
    return UNC_PATH_RE.test(p.trim())
}

@Injectable()
export class URLHandler extends LinkHandler {
    // From https://urlregex.com/
    // with "-" added to last group (https://github.com/Eugeny/tabby/issues/5611)
    regex = /((([A-Za-z]{3,9}:(?:\/\/)?)(?:[\-;:&=\+\$,\w]+@)?[A-Za-z0-9\.\-]+|(?:www\.|[\-;:&=\+\$,\w]+@)[A-Za-z0-9\.\-]+)((:((6553[0-5])|(655[0-2][0-9])|(65[0-4][0-9]{2})|(6[0-4][0-9]{3})|([1-5][0-9]{4})|([0-5]{1,5})|([0-9]{1,4})))?(?:\/[\+~%\/\.\w\-_]*)?\??(?:[\-\+=&;%@\.\w_]*)#?(?:[\.\!\/\\\w-]*))?)(?<!;)/

    priority = 5

    constructor (private platform: PlatformService) {
        super()
    }

    override async verify (uri: string): Promise<boolean> {
        return isAllowedExternalURL(uri)
    }

    handle (uri: string): void {
        if (!isAllowedExternalURL(uri)) {
            return
        }
        const target = /^www\./i.test(uri.trim()) ? `http://${uri.trim()}` : uri
        this.platform.openExternal(target)
    }
}

@Injectable()
export class IPHandler extends LinkHandler {
    regex = /\b((2[0-4]\d|25[0-5]|[01]?\d\d?)\.){3}(2[0-4]\d|25[0-5]|[01]?\d\d?)/

    priority = 4

    constructor (private platform: PlatformService) {
        super()
    }

    handle (uri: string): void {
        this.platform.openExternal(`http://${uri}`)
    }
}

export class BaseFileHandler extends LinkHandler {
    constructor (
        protected toastr: ToastrService,
        protected platform: PlatformService,
    ) {
        super()
    }

    async handle (uri: string): Promise<void> {
        if (isUNCPath(uri)) {
            return
        }
        try {
            await this.platform.openExternal(pathToFileURL(uri).href)
        } catch (err) {
            this.toastr.error(err.toString())
        }
    }

    async verify (uri: string): Promise<boolean> {
        // Never call fs.access() on UNC paths (\\host\share or //host/share):
        // on Windows that triggers an outbound SMB connection and leaks NTLMv2.
        if (isUNCPath(uri)) {
            return false
        }
        try {
            await fs.access(uri)
            return true
        } catch {
            return false
        }
    }

    async convert (uri: string, tab?: BaseTerminalTabComponent<any>): Promise<string> {
        let p = untildify(uri)
        if (!path.isAbsolute(p) && tab) {
            const cwd = await tab.session?.getWorkingDirectory()
            if (cwd) {
                p = path.resolve(cwd, p)
            }
        }
        return p
    }
}

@Injectable()
export class UnixFileHandler extends BaseFileHandler {
    // Only absolute and home paths
    regex = /[~]?(\/[\w\d.~-]{1,100})+/

    constructor (
        protected toastr: ToastrService,
        protected platform: PlatformService,
    ) {
        super(toastr, platform)
    }
}


@Injectable()
export class WindowsFileHandler extends BaseFileHandler {
    regex = /(([a-zA-Z]:|\\|~)[\\/][\w\-()\\/.]{1,1024}|"([a-zA-Z]:|\\)[\\/][\w\s\-()\\/.]{1,1024}")/

    constructor (
        protected toastr: ToastrService,
        protected platform: PlatformService,
    ) {
        super(toastr, platform)
    }

    convert (uri: string, tab?: BaseTerminalTabComponent<any>): Promise<string> {
        const sanitizedUri = uri.replace(/"/g, '')
        return super.convert(sanitizedUri, tab)
    }
}
