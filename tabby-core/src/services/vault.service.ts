import * as crypto from 'crypto'
import { promisify } from 'util'
import { Injectable, NgZone } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { AsyncSubject, Subject, Observable } from 'rxjs'
import { wrapPromise, serializeFunction } from '../utils'
import { UnlockVaultModalComponent } from '../components/unlockVaultModal.component'
import { NotificationsService } from './notifications.service'
import { SelectorService } from './selector.service'
import { FileProvider } from '../api/fileProvider'
import { PlatformService } from '../api/platform'
import { TranslateService } from '@ngx-translate/core'

const PBKDF_ITERATIONS = 100000
const PBKDF_DIGEST = 'sha512'
const PBKDF_SALT_LENGTH_V2 = 128 / 8
const CRYPT_ALG_V1 = 'aes-256-cbc'
const CRYPT_ALG_V2 = 'aes-256-gcm'
const CRYPT_KEY_LENGTH = 256 / 8
const CRYPT_IV_LENGTH_V2 = 96 / 8

export interface StoredVault {
    version: number
    contents: string
    keySalt: string
    iv: string
    authTag?: string
}

export interface VaultSecret {
    type: string
    key: VaultSecretKey
    value: string
}

export interface VaultFileSecret extends VaultSecret {
    key: {
        id: string
        description: string
    }
}

export interface Vault {
    config: any
    secrets: VaultSecret[]
}

/**
 * Identifies a secret within its type. A plugin's own secret type may include a `description` field, which the Vault
 * settings page shows as the secret's label (the key is otherwise shown as JSON).
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface VaultSecretKey { }

function migrateVaultContent (content: any): Vault {
    return {
        config: content.config,
        secrets: content.secrets ?? [],
    }
}

function deriveVaultKey (passphrase: string, salt: Buffer): Promise<Buffer> {
    return promisify(crypto.pbkdf2)(
        Buffer.from(passphrase),
        salt,
        PBKDF_ITERATIONS,
        CRYPT_KEY_LENGTH,
        PBKDF_DIGEST,
    )
}

export async function encryptVault (content: Vault, passphrase: string): Promise<StoredVault> {
    const keySalt = await promisify(crypto.randomBytes)(PBKDF_SALT_LENGTH_V2)
    const iv = await promisify(crypto.randomBytes)(CRYPT_IV_LENGTH_V2)
    const key = await deriveVaultKey(passphrase, keySalt)

    const plaintext = JSON.stringify(content)
    const cipher = crypto.createCipheriv(CRYPT_ALG_V2, key, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()])
    const authTag = cipher.getAuthTag()

    return {
        version: 2,
        contents: encrypted.toString('base64'),
        keySalt: keySalt.toString('hex'),
        iv: iv.toString('hex'),
        authTag: authTag.toString('hex'),
    }
}

export async function decryptVault (vault: StoredVault, passphrase: string): Promise<Vault> {
    if (vault.version !== 1 && vault.version !== 2) {
        throw new Error(`Unsupported vault format version ${vault.version}`)
    }
    const keySalt = Buffer.from(vault.keySalt, 'hex')
    const key = await deriveVaultKey(passphrase, keySalt)
    const iv = Buffer.from(vault.iv, 'hex')
    const encrypted = Buffer.from(vault.contents, 'base64')

    if (vault.version === 2) {
        if (!vault.authTag) {
            throw new Error('Missing vault authentication tag')
        }
        const authTag = Buffer.from(vault.authTag, 'hex')
        if (iv.length !== CRYPT_IV_LENGTH_V2 || authTag.length !== 16) {
            throw new Error('Invalid vault v2 IV or authentication tag length')
        }
        const decipher = crypto.createDecipheriv(CRYPT_ALG_V2, key, iv, { authTagLength: 16 })
        decipher.setAuthTag(authTag)
        const plaintext = decipher.update(encrypted, undefined, 'utf-8') + decipher.final('utf-8')
        return migrateVaultContent(JSON.parse(plaintext))
    }

    const decipher = crypto.createDecipheriv(CRYPT_ALG_V1, key, iv)
    const plaintext = decipher.update(encrypted, undefined, 'utf-8') + decipher.final('utf-8')
    return migrateVaultContent(JSON.parse(plaintext))
}

export const VAULT_SECRET_TYPE_FILE = 'file'

// Don't make it accessible through VaultService fields
let _rememberedPassphrase: string|null = null
let _rememberedPassphraseTimer: ReturnType<typeof setTimeout>|null = null

@Injectable({ providedIn: 'root' })
export class VaultService {
    /** Fires once when the config is loaded */
    get ready$ (): Observable<boolean> { return this.ready }

    get contentChanged$ (): Observable<void> { return this.contentChanged }

    store: StoredVault|null = null
    private ready = new AsyncSubject<boolean>()
    private contentChanged = new Subject<void>()
    private writeQueue: Promise<void> = Promise.resolve()

    private enqueueWrite<T> (fn: () => Promise<T>): Promise<T> {
        const task = this.writeQueue.then(fn)
        this.writeQueue = task.then(() => undefined, () => undefined)
        return task
    }

    /** @hidden */
    private constructor (
        private zone: NgZone,
        private notifications: NotificationsService,
        private ngbModal: NgbModal,
        private translate: TranslateService,
    ) {
        this.getPassphrase = serializeFunction(this.getPassphrase.bind(this))
    }

    async setEnabled (enabled: boolean, passphrase?: string): Promise<void> {
        return this.enqueueWrite(async () => {
            if (enabled) {
                if (!this.store) {
                    await this.saveInternal(migrateVaultContent({}), passphrase)
                }
            } else {
                this.forgetPassphrase()
                this.store = null
                this.contentChanged.next()
            }
        })
    }

    isOpen (): boolean {
        return !!_rememberedPassphrase
    }

    forgetPassphrase (): void {
        if (_rememberedPassphraseTimer) {
            clearTimeout(_rememberedPassphraseTimer)
            _rememberedPassphraseTimer = null
        }
        _rememberedPassphrase = null
    }

    async decrypt (storage: StoredVault, passphrase?: string): Promise<Vault> {
        if (!passphrase) {
            passphrase = await this.getPassphrase()
        }
        try {
            return await wrapPromise(this.zone, decryptVault(storage, passphrase))
        } catch (e) {
            this.forgetPassphrase()
            const msg = String(e)
            if (msg.includes('BAD_DECRYPT') || msg.includes('unable to authenticate data')) {
                this.notifications.error(this.translate.instant('Incorrect passphrase'))
            }
            throw e
        }
    }

    async load (passphrase?: string): Promise<Vault|null> {
        if (!this.store) {
            return null
        }
        return this.decrypt(this.store, passphrase)
    }

    async encrypt (vault: Vault, passphrase?: string): Promise<StoredVault|null> {
        if (!passphrase) {
            passphrase = await this.getPassphrase()
        }
        if (_rememberedPassphrase) {
            _rememberedPassphrase = passphrase
        }
        return wrapPromise(this.zone, encryptVault(vault, passphrase))
    }

    async save (vault: Vault, passphrase?: string): Promise<void> {
        return this.enqueueWrite(() => this.saveInternal(vault, passphrase))
    }

    /**
     * Atomically updates `vault.config` and re-encrypts inside the same write
     * queue used by addSecret/updateSecret/removeSecret so concurrent secret
     * writes and config saves never overwrite each other.
     */
    async encryptWithConfig (config: any): Promise<StoredVault> {
        return this.enqueueWrite(async () => {
            const vault = await this.load()
            if (!vault) {
                throw new Error('Vault not configured')
            }
            vault.config = config
            const encrypted = await this.encrypt(vault)
            if (!encrypted) {
                throw new Error('Failed to encrypt vault')
            }
            this.store = encrypted
            return encrypted
        })
    }

    private async saveInternal (vault: Vault, passphrase?: string): Promise<void> {
        await this.ready$.toPromise()
        this.store = await this.encrypt(vault, passphrase)
        this.contentChanged.next()
    }

    async getPassphrase (): Promise<string> {
        if (!_rememberedPassphrase) {
            const modal = this.ngbModal.open(UnlockVaultModalComponent)
            const result = await modal.result.catch(() => null)
            if (!result) {
                throw new Error('Vault unlock cancelled')
            }
            const { passphrase, rememberFor } = result
            if (_rememberedPassphraseTimer) {
                clearTimeout(_rememberedPassphraseTimer)
            }
            _rememberedPassphraseTimer = setTimeout(() => {
                _rememberedPassphraseTimer = null
                _rememberedPassphrase = null
                // avoid multiple consequent prompts
            }, Math.max(1000, rememberFor * 60000))
            _rememberedPassphrase = passphrase
        }

        return _rememberedPassphrase!
    }

    async getSecret (type: string, key: VaultSecretKey): Promise<VaultSecret|null> {
        await this.ready$.toPromise()
        const vault = await this.load()
        if (!vault) {
            return null
        }
        let vaultSecret = vault.secrets.find(s => s.type === type && this.keyMatches(key, s))
        if (!vaultSecret && 'host' in key && (key as any).host !== '') {
            // search for secret without host in vault (like a default user/password used in multiple servers)
            const hostlessKey = { ...key, host: '' }
            vaultSecret = vault.secrets.find(s => s.type === type && this.keyMatches(hostlessKey, s))
        }
        return vaultSecret ?? null
    }

    async addSecret (secret: VaultSecret): Promise<void> {
        return this.enqueueWrite(async () => {
            await this.ready$.toPromise()
            const vault = await this.load()
            if (!vault) {
                return
            }
            vault.secrets = vault.secrets.filter(s => s.type !== secret.type || !this.keyMatches(secret.key, s))
            vault.secrets.push(secret)
            await this.saveInternal(vault)
        })
    }

    async updateSecret (secret: VaultSecret, update: VaultSecret): Promise<void> {
        return this.enqueueWrite(async () => {
            await this.ready$.toPromise()
            const vault = await this.load()
            if (!vault) {
                return
            }
            const target = vault.secrets.find(s => s.type === secret.type && this.keyMatches(secret.key, s))
            if (!target) {
                return
            }
            Object.assign(target, update)
            await this.saveInternal(vault)
        })
    }

    async removeSecret (type: string, key: VaultSecretKey): Promise<void> {
        return this.enqueueWrite(async () => {
            await this.ready$.toPromise()
            const vault = await this.load()
            if (!vault) {
                return
            }
            vault.secrets = vault.secrets.filter(s => s.type !== type || !this.keyMatches(key, s))
            await this.saveInternal(vault)
        })
    }

    private keyMatches (key: VaultSecretKey, secret: VaultSecret): boolean {
        // `description` is an optional UI display label stored alongside
        // identifying keys (e.g. VaultFileSecret `{ id, description }` queried
        // via `{ id }`); compare the identifying keys strictly while rejecting
        // empty keys that would otherwise wildcard-match every entry.
        const identifyingKeys = (obj: VaultSecretKey): string[] => {
            const keys = Object.keys(obj)
            const nonDisplay = keys.filter(k => k !== 'description')
            return nonDisplay.length ? nonDisplay : keys
        }
        const keyNames = identifyingKeys(key)
        const secretKeyNames = identifyingKeys(secret.key)
        return keyNames.length > 0
            && keyNames.length === secretKeyNames.length
            && keyNames.every(k => secret.key[k] === key[k])
    }

    setStore (store: StoredVault): void {
        this.store = store
        this.ready.next(true)
        this.ready.complete()
    }

    isEnabled (): boolean {
        return !!this.store
    }
}


@Injectable()
export class VaultFileProvider extends FileProvider {
    name = 'Vault'
    prefix = 'vault://'

    constructor (
        private vault: VaultService,
        private platform: PlatformService,
        private selector: SelectorService,
        private zone: NgZone,
    ) {
        super()
    }

    async isAvailable (): Promise<boolean> {
        return this.vault.isEnabled()
    }

    async selectAndStoreFile (description: string): Promise<string> {
        const vault = await this.vault.load()
        if (!vault) {
            throw new Error('Vault is locked')
        }
        const files = vault.secrets.filter(x => x.type === VAULT_SECRET_TYPE_FILE) as VaultFileSecret[]
        if (files.length) {
            const ADD_NEW = Symbol('add-new-file')
            const result = await this.selector.show<VaultFileSecret|typeof ADD_NEW>('Select file', [
                {
                    name: 'Add a new file',
                    icon: 'fas fa-plus',
                    result: ADD_NEW,
                },
                ...files.map(f => ({
                    name: f.key.description,
                    icon: 'fas fa-file',
                    result: f,
                })),
            ]).catch(() => null)
            if (!result) {
                throw new Error('Cancelled')
            }
            if (result !== ADD_NEW) {
                return `${this.prefix}${result.key.id}`
            }
        }
        return this.addNewFile(description)
    }

    async addNewFile (description: string): Promise<string> {
        const transfers = await this.platform.startUpload()
        if (!transfers.length) {
            throw new Error('Nothing selected')
        }
        const transfer = transfers[0]
        const id = (await wrapPromise(this.zone, promisify(crypto.randomBytes)(32))).toString('hex')
        await this.vault.addSecret({
            type: VAULT_SECRET_TYPE_FILE,
            key: {
                id,
                description: `${description} (${transfer.getName()})`,
            },
            value: Buffer.from(await transfer.readAll()).toString('base64'),
        })
        return `${this.prefix}${id}`
    }

    async retrieveFile (key: string): Promise<Buffer> {
        if (!key.startsWith(this.prefix)) {
            throw new Error('Incorrect type')
        }
        const secret = await this.vault.getSecret(VAULT_SECRET_TYPE_FILE, { id: key.substring(this.prefix.length) })
        if (!secret) {
            throw new Error('Not found')
        }
        return Buffer.from(secret.value, 'base64')
    }
}
