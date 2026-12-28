import * as fs from 'fs/promises'
import * as crypto from 'crypto'
import * as tmp from 'tmp-promise'
import { Injectable } from '@angular/core'
import { ConfigService, FileProvidersService, HostAppService, Platform, PlatformService, ProfilesService } from 'tabby-core'
import { SSHSession } from '../session/ssh'
import { SSHProfile } from '../api'
import { PasswordStorageService } from './passwordStorage.service'

@Injectable({ providedIn: 'root' })
export class SSHService {
    private detectedWinSCPPath: string | null

    private constructor (
        private passwordStorage: PasswordStorageService,
        private config: ConfigService,
        private profilesService: ProfilesService,
        hostApp: HostAppService,
        private platform: PlatformService,
        private fileProviders: FileProvidersService,
    ) {
        if (hostApp.platform === Platform.Windows) {
            this.detectedWinSCPPath = platform.getWinSCPPath()
        }
    }

    getWinSCPPath (): string|undefined {
        return this.detectedWinSCPPath ?? this.config.store.ssh.winSCPPath
    }

    async generateWinSCPXTunnelURI (jumpHostProfile: SSHProfile|null): Promise<{ uri: string|null, privateKeyFile?: tmp.FileResult|null }> {
        let uri = ''
        let tmpFile: tmp.FileResult|null = null
        if (jumpHostProfile) {
            uri += ';x-tunnel=1'
            const jumpHostname = jumpHostProfile.options.host
            uri += `;x-tunnelhostname=${encodeURIComponent(jumpHostname)}`
            const jumpPort = jumpHostProfile.options.port ?? 22
            uri += `;x-tunnelportnumber=${jumpPort}`
            const jumpUsername = jumpHostProfile.options.user
            uri += `;x-tunnelusername=${encodeURIComponent(jumpUsername)}`
            if (jumpHostProfile.options.auth === 'password') {
                const jumpPassword = await this.passwordStorage.loadPassword(jumpHostProfile, jumpUsername)
                if (jumpPassword != null) {
                    uri += `;x-tunnelpasswordplain=${encodeURIComponent(jumpPassword)}`
                }
            }
            if (jumpHostProfile.options.auth === 'publicKey' && jumpHostProfile.options.privateKeys.length > 0) {
                const privateKeyPairs = await this.convertPrivateKeyFileToPuTTYFormat(jumpHostProfile)
                tmpFile = privateKeyPairs.privateKeyFile
                if (tmpFile) {
                    uri += `;x-tunnelpublickeyfile=${encodeURIComponent(tmpFile.path)}`
                }
                if (privateKeyPairs.passphrase != null) {
                    uri += `;x-tunnelpassphraseplain=${encodeURIComponent(privateKeyPairs.passphrase)}`
                }
            }
        }
        return { uri: uri, privateKeyFile: tmpFile?? null }
    }

    async getWinSCPURI (profile: SSHProfile, cwd?: string, username?: string): Promise<{ uri: string, privateKeyFile?: tmp.FileResult|null }> {
        const effectiveUser = username ?? profile.options.user
        let uri = `scp://${encodeURIComponent(effectiveUser)}`
        const password = await this.passwordStorage.loadPassword(profile, username)
        if (password != null) {
            uri += ':' + encodeURIComponent(password)
        }
        let tmpFile: tmp.FileResult|null = null
        if (profile.options.jumpHost) {
            const rawJump = (await this.profilesService.getProfiles()).find(x => x.id === profile.options.jumpHost) ?? null
            const jumpHostProfile = rawJump ? this.profilesService.getConfigProxyForProfile<SSHProfile>(rawJump) : null
            const xTunnelParams = await this.generateWinSCPXTunnelURI(jumpHostProfile)
            uri += xTunnelParams.uri ?? ''
            tmpFile = xTunnelParams.privateKeyFile ?? null
        }
        const encodedCwd = (cwd ?? '/').split('/').map(segment => encodeURIComponent(segment)).join('/')
        const port = profile.options.port ?? 22
        if (profile.options.host.includes(':')) {
            uri += `@[${profile.options.host}]:${port}${encodedCwd}`
        } else {
            uri += `@${encodeURIComponent(profile.options.host)}:${port}${encodedCwd}`
        }
        return { uri, privateKeyFile: tmpFile ?? null }
    }

    async convertPrivateKeyFileToPuTTYFormat (profile: SSHProfile): Promise<{ passphrase: string|null, privateKeyFile: tmp.FileResult|null }> {
        if (profile.options.privateKeys.length === 0) {
            throw new Error('No private keys in profile')
        }
        const path = this.getWinSCPPath()
        if (!path) {
            throw new Error('WinSCP not found')
        }
        let tmpPrivateKeyFile: tmp.FileResult|null = null
        let passphrase: string|null = null
        const tmpFile: tmp.FileResult = await tmp.file({ mode: 0o600 })
        try {
            const portStr = String(profile.options.port ?? 22)
            for (const rawPk of profile.options.privateKeys) {
                const pk = rawPk
                    .replace(/%h/g, () => profile.options.host)
                    .replace(/%r/g, () => profile.options.user)
                    .replace(/%p/g, () => portStr)
                const buffer = await this.fileProviders.retrieveFile(pk)
                const privateKeyContent = buffer.toString()
                await fs.writeFile(tmpFile.path, privateKeyContent, { mode: 0o600 })
                const keyHash = crypto.createHash('sha512').update(privateKeyContent).digest('hex')
                const savedPassphrase = await this.passwordStorage.loadPrivateKeyPassword(keyHash)
                // WinSCP's /keygen refuses PPK input with nothing to change ("No action specified"), so use PuTTY keys as-is
                if (privateKeyContent.trimStart().startsWith('PuTTY-User-Key-File-')) {
                    tmpPrivateKeyFile = tmpFile
                    passphrase = savedPassphrase
                    break
                }
                const winSCPcom = path.replace(/\.exe$/i, '.com')
                const keygenArgs = ['/keygen', tmpFile.path, '-o', tmpFile.path, '--old-passphrase', savedPassphrase ?? '']
                try {
                    await this.platform.exec(winSCPcom, keygenArgs)
                } catch (error) {
                    console.warn('Could not convert private key ', error)
                    continue
                }
                tmpPrivateKeyFile = tmpFile
                passphrase = savedPassphrase
                break
            }
        } finally {
            if (!tmpPrivateKeyFile) {
                await tmpFile.cleanup().catch(() => undefined)
            }
        }
        return { passphrase, privateKeyFile: tmpPrivateKeyFile }
    }

    async launchWinSCP (session: SSHSession): Promise<void> {
        const path = this.getWinSCPPath()
        if (!path) {
            return
        }
        const winscpParms = await this.getWinSCPURI(session.profile, undefined, session.authUsername ?? undefined)
        const args = [winscpParms.uri]

        let tmpFile: tmp.FileResult|null = null
        let launched = false
        let startedAt = 0
        try {
            if (session.usedPrivateKey && session.profile.options.privateKeys.length > 0) {
                const profile = session.profile
                const privateKeyPairs = await this.convertPrivateKeyFileToPuTTYFormat(profile)
                tmpFile = privateKeyPairs.privateKeyFile
                if (tmpFile) {
                    args.push(`/privatekey=${tmpFile.path}`)
                }
                if (privateKeyPairs.passphrase != null) {
                    args.push(`/passphrase=${privateKeyPairs.passphrase}`)
                }
            }
            launched = true
            startedAt = Date.now()
            await this.platform.exec(path, args)
        } finally {
            const cleanup = () => {
                void tmpFile?.cleanup().catch(() => undefined)
                void winscpParms.privateKeyFile?.cleanup().catch(() => undefined)
            }
            // If WinSCP handed off to an already-running instance and exited
            // immediately, keep temp keys alive briefly so the target instance
            // can read them before removal.
            if (launched && Date.now() - startedAt < 2000 && Boolean(tmpFile ?? winscpParms.privateKeyFile)) {
                const timer = setTimeout(cleanup, 10_000)
                timer.unref()
            } else {
                cleanup()
            }
        }
    }
}
