import deepClone from 'clone-deep'
import deepEqual from 'deep-equal'
import { v4 as uuidv4 } from 'uuid'
import * as yaml from 'js-yaml'
import { Observable, Subject, AsyncSubject, lastValueFrom } from 'rxjs'
import { Injectable, Inject, Optional } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { ConfigProvider } from '../api/configProvider'
import { PlatformService } from '../api/platform'
import { HostAppService } from '../api/hostApp'
import { PLUGIN_MODULES } from '../api/mainProcess'
import { Vault, VaultService } from './vault.service'
import { resolveVibrancyStyle, serializeFunction } from '../utils'
import { PartialProfileGroup, ProfileGroup } from '../api/profileProvider'
const deepmerge = require('deepmerge')

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export const configMerge = (a, b) => deepmerge(a, b, { arrayMerge: (_d, s) => s }) // eslint-disable-line @typescript-eslint/no-var-requires

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export const configMergeByDefault = (a, b) => deepmerge(a, b) // eslint-disable-line @typescript-eslint/no-var-requires

/**
 * Ordered config migrations. Each `run` mutates the store; the framework writes
 * `config.version` after a migration succeeds, so a throwing migration is
 * re-run on the next boot. The loop re-evaluates `config.version` top-down, so
 * only the steps above the stored version run, in order.
 */
interface AnyConfigMigration { version: number, run: (config: any) => void }

const CONFIG_MIGRATIONS: AnyConfigMigration[] = [
    {
        version: 1,
        run: config => {
            for (const connection of config.ssh?.connections ?? []) {
                if (connection.privateKey) {
                    connection.privateKeys = [connection.privateKey]
                    delete connection.privateKey
                }
            }
        },
    },
    {
        version: 2,
        run: config => {
            config.profiles ??= []
            if (config.terminal?.recoverTabs !== undefined) {
                config.recoverTabs = config.terminal.recoverTabs
                delete config.terminal.recoverTabs
            }
            for (const profile of config.terminal?.profiles ?? []) {
                if (profile.sessionOptions) {
                    profile.options = profile.sessionOptions
                    delete profile.sessionOptions
                }
                profile.type = 'local'
                profile.id = `local:custom:${uuidv4()}`
            }
            if (config.terminal?.profiles) {
                config.profiles = config.terminal.profiles
                delete config.terminal.profiles
                delete config.terminal.environment
                delete config.terminal.profile
            }
        },
    },
    {
        version: 3,
        run: config => {
            delete config.ssh?.recentConnections
            for (const c of config.ssh?.connections ?? []) {
                const p = {
                    id: `ssh:${uuidv4()}`,
                    type: 'ssh',
                    icon: 'fas fa-desktop',
                    name: c.name,
                    group: c.group ?? undefined,
                    color: c.color,
                    disableDynamicTitle: c.disableDynamicTitle,
                    options: c,
                }
                config.profiles.push(p)
            }
            for (const p of config.profiles ?? []) {
                if (p.type === 'ssh') {
                    if (p.options.jumpHost) {
                        p.options.jumpHost = config.profiles.find(x => x.name === p.options.jumpHost)?.id
                    }
                }
            }
            for (const c of config.serial?.connections ?? []) {
                const p = {
                    id: `serial:${uuidv4()}`,
                    type: 'serial',
                    icon: 'fas fa-microchip',
                    name: c.name,
                    group: c.group ?? undefined,
                    color: c.color,
                    options: c,
                }
                config.profiles.push(p)
            }
            delete config.ssh?.connections
            delete config.serial?.connections
            delete window.localStorage.lastSerialConnection
        },
    },
    {
        version: 4,
        run: config => {
            for (const p of config.profiles ?? []) {
                if (!p.id) {
                    p.id = `${p.type}:custom:${uuidv4()}`
                }
            }
        },
    },
    {
        version: 5,
        run: config => {
            const groups: PartialProfileGroup<ProfileGroup>[] = []
            for (const p of config.profiles ?? []) {
                if (!(p.group ?? '').trim()) {
                    continue
                }

                let group = groups.find(x => x.name === p.group)
                if (!group) {
                    group = {
                        id: `${uuidv4()}`,
                        name: `${p.group}`,
                    }
                    groups.push(group)
                }
                p.group = group.id
            }

            const profileGroupCollapsed = JSON.parse(window.localStorage.profileGroupCollapsed ?? '{}')
            for (const g of groups) {
                if (profileGroupCollapsed[g.name]) {
                    const collapsed = profileGroupCollapsed[g.name]
                    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                    delete profileGroupCollapsed[g.name]
                    profileGroupCollapsed[g.id] = collapsed
                }
            }
            window.localStorage.profileGroupCollapsed = JSON.stringify(profileGroupCollapsed)

            config.groups = groups
        },
    },
    {
        version: 6,
        run: config => {
            if (config.ssh?.clearServiceMessagesOnConnect === false) {
                config.profileDefaults ??= {}
                config.profileDefaults.ssh ??= {}
                config.profileDefaults.ssh.clearServiceMessagesOnConnect = false
                delete config.ssh?.clearServiceMessagesOnConnect
            }
        },
    },
    {
        version: 7,
        run: config => {
            if (!config.configSync?.host || config.configSync?.host === 'https://api.tabby.sh') {
                config.configSync ??= {}
                delete config.configSync.host
                delete config.configSync.token
            }
        },
    },
    {
        version: 8,
        run: config => {
            if (config.profileDefaults?.ssh?.options?.algorithms?.compression) {
                config.profileDefaults.ssh.options.algorithms.compression = ['none']
            }
            for (const p of config.profiles ?? []) {
                if (p.options?.algorithms?.compression) {
                    p.options.algorithms.compression = ['none']
                }
            }
        },
    },
    {
        version: 9,
        run: config => {
            // Workspace/session semantic consolidation
            if (config.recoverTabs !== undefined) {
                config.workspace ??= {}
                config.workspace.recoverTabs = config.recoverTabs
                delete config.recoverTabs
            }
            delete config.enableAutomaticUpdates
        },
    },
    {
        version: 10,
        run: config => {
            // Native window frame option was removed; the frame concept no
            // longer exists (only the thin custom frame is rendered).
            delete config.appearance?.frame
        },
    },
    {
        version: 11,
        run: config => {
            // Per-profile / per-provider / per-group hotkey namespaces were
            // never exposed in the UI and are dead (v3 removed builtin profiles).
            delete config.hotkeys?.profile
            delete config.hotkeys?.['profile-selectors']
            delete config.hotkeys?.['group-selectors']
        },
    },
    {
        version: 12,
        run: config => {
            // Hotkey ids renamed to match session granularity
            const remap = {
                'pane-nav-previous': 'session-nav-previous',
                'pane-nav-next': 'session-nav-next',
                'close-pane': 'close-session',
            }
            if (config.hotkeys) {
                for (const old of Object.keys(remap)) {
                    if (config.hotkeys[old] !== undefined) {
                        config.hotkeys[remap[old]] = config.hotkeys[old]
                        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                        delete config.hotkeys[old]
                    }
                }
            }
        },
    },
    {
        version: 13,
        run: config => {
            // Pane size +/- hotkeys were replaced by 8 splitter-move hotkeys
            for (const old of ['pane-increase-vertical', 'pane-decrease-vertical', 'pane-increase-horizontal', 'pane-decrease-horizontal']) {
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete config.hotkeys?.[old]
            }
        },
    },
    {
        version: 14,
        run: config => {
            // R3 cleanup: dead hotkey ns/keys and removed options that the
            // workspace & terminal refactor dropped but old saved configs
            // (and the v11-v13 migrations) still carry.
            for (const old of ['rearrange-panes', 'pane-maximize', 'pane-focus-all', 'focus-all-tabs', 'settings-tab']) {
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete config.hotkeys?.[old]
            }
            delete config.terminal?.showBuiltinProfiles
            delete config.enableAnalytics
        },
    },
    {
        version: 15,
        run: config => {
            // Frame-mode concept removed entirely: the app only renders the
            // thin custom frame (menus live in the title-bar hamburger now).
            delete config.appearance?.frame
        },
    },
    {
        version: 16,
        run: config => {
            // Vibrancy collapsed into a single style enum
            // (`off`/`blur`/`acrylic`). `appearance.vibrancyType` was never
            // written by the UI, and `hacks.enableFluentBackground` only
            // duplicated the old boolean.
            const appearance = config.appearance ??= {}
            if (typeof appearance.vibrancy === 'boolean') {
                appearance.vibrancy = appearance.vibrancy
                    ? config.hacks?.enableFluentBackground ? 'acrylic' : 'blur'
                    : 'off'
            }
            delete appearance.vibrancyType
            delete config.hacks?.enableFluentBackground
            // Leave behind a style this machine can actually render: on
            // Windows 10 1803+ `blur` maps to the deprecated blurbehind accent
            // state, which paints a solid fill instead of blurring the desktop.
            appearance.vibrancy = resolveVibrancyStyle(appearance.vibrancy)
        },
    },
    {
        version: 17,
        run: config => {
            // Window opacity faded the entire window, text included, which made
            // it useless in practice. `appearance.vibrancyTint` replaces it and
            // only controls how strongly the tint covers the blurred backdrop.
            delete config.appearance?.opacity
        },
    },
    {
        version: 18,
        run: config => {
            // The v11-v14 steps only run for configs below their version, so a
            // config already at the latest version keeps their stale hotkey ids
            // forever. Sweep them again for those files.
            for (const old of [
                'profile', 'profile-selectors', 'group-selectors',
                'pane-nav-previous', 'pane-nav-next', 'close-pane',
                'pane-increase-vertical', 'pane-decrease-vertical',
                'pane-increase-horizontal', 'pane-decrease-horizontal',
                'rearrange-panes', 'pane-maximize', 'pane-focus-all',
                'focus-all-tabs', 'settings-tab',
            ]) {
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete config.hotkeys?.[old]
            }
        },
    },
]

const LATEST_VERSION = CONFIG_MIGRATIONS.length

function isStructuralMember (v): v is AnyRec {
    return v instanceof Object && !(v instanceof Array) &&
        Object.keys(v).length > 0 && !v.__nonStructural
}

function isNonStructuralObjectMember (v): boolean {
    return v instanceof Object && (v instanceof Array || v.__nonStructural)
}

// eslint-disable-next-line @typescript-eslint/no-type-alias
type AnyRec = Record<string, any>

// eslint-disable-next-line @typescript-eslint/no-type-alias
type IsRecord<T> = T extends object
    // eslint-disable-next-line @typescript-eslint/ban-types
    ? (T extends Function ? false : true)
    : false

// eslint-disable-next-line @typescript-eslint/no-type-alias
export type ProxifiedConfig<T extends AnyRec> = {
    [K in keyof T]:
    IsRecord<T[K]> extends true
        ? ProxifiedConfig<T[K]>   // structural -> nested proxy
        : T[K];                        // leaf -> original type
}

// eslint-disable-next-line @typescript-eslint/no-type-alias
export type FullyDefined<T> = T extends object
    ? { [K in keyof T]-?: FullyDefined<T[K]> }
    : T

/** @hidden */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class ConfigProxy<T extends AnyRec> {
    constructor (real: Partial<T>, defaults: T) {
        for (const key in defaults) {
            if (isStructuralMember(defaults[key])) {
                if (!real[key] || typeof real[key] !== 'object' || Array.isArray(real[key])) {
                    real[key] = {} as any
                }
                const proxy = new ConfigProxy(real[key] as any, defaults[key])
                Object.defineProperty(
                    this,
                    key,
                    {
                        enumerable: true,
                        configurable: false,
                        get: () => proxy,
                    },
                )
            } else {
                Object.defineProperty(
                    this,
                    key,
                    {
                        enumerable: true,
                        configurable: false,
                        get: () => this.__getValue(key),
                        set: (value) => {
                            this.__setValue(key, value)
                        },
                    },
                )
            }
        }

        this.__getValue = (key: keyof T) => { // eslint-disable-line @typescript-eslint/unbound-method
            if (real[key] !== undefined) {
                return real[key]
            } else {
                if (isNonStructuralObjectMember(defaults[key])) {
                    // The object might be modified outside
                    real[key] = this.__getDefault(key)
                    delete real[key].__nonStructural
                    return real[key]
                }
                return this.__getDefault(key)
            }
        }

        this.__getDefault = (key: keyof T) => { // eslint-disable-line @typescript-eslint/unbound-method
            return deepClone(defaults[key])
        }

        this.__setDefaults = (newDefaults: T) => { // eslint-disable-line @typescript-eslint/unbound-method
            for (const key in defaults) {
                if (isStructuralMember(defaults[key]) && isStructuralMember(newDefaults[key])) {
                    (this as any)[key].__setDefaults(newDefaults[key])
                }
            }
            defaults = newDefaults
        }

        this.__setValue = (key: keyof T, value: any) => { // eslint-disable-line @typescript-eslint/unbound-method
            if (deepEqual(value, this.__getDefault(key))) {
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete real[key]
            } else {
                real[key] = value
            }
        }

        this.__cleanup = () => { // eslint-disable-line @typescript-eslint/unbound-method
            // Trigger removal of default values
            for (const key in defaults) {
                if (isStructuralMember(defaults[key])) {
                    (this as any)[key].__cleanup()
                } else {
                    const v = this.__getValue(key)
                    this.__setValue(key, v)
                }
            }
        }
    }

    // The constructor shadows these with closures over `real`/`defaults`; the
    // declarations only exist so TypeScript knows the members' shapes.
    declare __getValue: (key: keyof T) => any
    declare __setValue: (key: keyof T, value: any) => void
    declare __setDefaults: (defaults: T) => void
    declare __getDefault: (key: keyof T) => any
    declare __cleanup: () => void
}

@Injectable({ providedIn: 'root' })
export class ConfigService {
    /**
     * Contains the actual config values
     */
    store: any

    /**
     * Whether an app restart is required due to recent changes
     */
    restartRequested: boolean

    /** Fires once when the config is loaded */
    get ready$ (): Observable<boolean> { return this.ready }

    private ready = new AsyncSubject<boolean>()
    private changed = new Subject<void>()
    private _store: any
    private defaults: any
    private servicesCache: Record<string, Function[]>|null = null // eslint-disable-line @typescript-eslint/ban-types

    get changed$ (): Observable<void> { return this.changed }

    /** @hidden */
    private constructor (
        private hostApp: HostAppService,
        private platform: PlatformService,
        private vault: VaultService,
        private translate: TranslateService,
        @Inject(ConfigProvider) private configProviders: ConfigProvider[],
        @Optional() @Inject(PLUGIN_MODULES) private pluginModules: any[]|null = null,
    ) {
        this.defaults = this.mergeDefaults()
        setTimeout(() => this.init())
        vault.contentChanged$.subscribe(() => {
            this.store.vault = vault.store
            void this.save().catch(err => console.error('Failed to persist vault config:', err))
        })
        this.save = serializeFunction(this.save.bind(this))
    }

    mergeDefaults (): unknown {
        const providers = this.configProviders
        return providers.map(provider => {
            let defaults = provider.platformDefaults[this.hostApp.configPlatform] ?? {}
            defaults = configMerge(
                defaults,
                provider.platformDefaults[this.hostApp.platform] ?? {},
            )
            if (provider.defaults) {
                defaults = configMerge(provider.defaults, defaults)
            }
            return defaults
        }).reduce(configMergeByDefault)
    }

    getDefaults (): Record<string, any> {
        const cleanup = o => {
            if (o instanceof Array) {
                return o.map(cleanup)
            } else if (o instanceof Object) {
                const r = {}
                for (const k of Object.keys(o)) {
                    if (k !== '__nonStructural') {
                        r[k] = cleanup(o[k])
                    }
                }
                return r
            } else {
                return o
            }
        }
        return cleanup(this.defaults)
    }

    private loadFailed = false

    async load (): Promise<void> {
        const content = await this.platform.loadConfig()
        const parsed = content ? yaml.load(content) : null
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            this._store = parsed
        } else {
            this._store = { version: LATEST_VERSION }
        }
        this._store = await this.maybeDecryptConfig(this._store)
        this.migrate(this._store)
        this.store = new ConfigProxy(this._store, this.defaults)
        this.vault.setStore(this.store.vault)
        this.loadFailed = false
    }

    async save (): Promise<void> {
        await lastValueFrom(this.ready$)
        if (this.loadFailed) {
            console.warn('Skipping automatic config save because the initial config failed to parse')
            return
        }
        if (!this._store) {
            throw new Error('Cannot save an empty store')
        }
        await this.persistStore(this._store)
        this.emitChange()
    }

    private async persistStore (store: any): Promise<void> {
        // Scrub undefined values
        let cleanStore = JSON.parse(JSON.stringify(store))
        cleanStore = await this.maybeEncryptConfig(cleanStore)
        if (cleanStore.encrypted && cleanStore.vault) {
            // Keep the in-memory store's encrypted vault blob in sync with disk.
            store.vault = cleanStore.vault
        }
        await this.platform.saveConfig(yaml.dump(cleanStore))
    }

    /**
     * Reads config YAML as string
     */
    readRaw (): string {
        // Scrub undefined values
        const cleanStore = JSON.parse(JSON.stringify(this._store))
        return yaml.dump(cleanStore)
    }

    /**
     * Writes config YAML as string
     */
    async writeRaw (data: string): Promise<void> {
        const parsed = yaml.load(data)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('Invalid config YAML: expected non-empty mapping object')
        }
        const previousStore = this._store
        const previousProxy = this.store
        const previousLoadFailed = this.loadFailed
        this._store = parsed
        this.store = new ConfigProxy(this._store, this.defaults)
        this.loadFailed = false
        try {
            await this.persistStore(this._store)
            await this.load()
            this.emitChange()
        } catch (err) {
            this._store = previousStore
            this.store = previousProxy
            this.loadFailed = previousLoadFailed
            throw err
        }
    }

    requestRestart (): void {
        this.restartRequested = true
    }

    /**
     * Filters a list of Angular services to only include those provided
     * by plugins that are enabled
     *
     * @typeparam T Base provider type
     */
    enabledServices<T extends object> (services: T[]|undefined): T[] { // eslint-disable-line @typescript-eslint/ban-types
        if (!services) {
            return []
        }
        if (!this.servicesCache) {
            this.servicesCache = {}
            for (const imp of this.pluginModules ?? []) {
                const module = imp.ngModule || imp
                if (module.ɵinj?.providers) {
                    this.servicesCache[module.pluginName] = module.ɵinj.providers.map(provider => {
                        return provider.useClass ?? provider.useExisting ?? provider
                    })
                }
            }
        }
        return services.filter(service => {
            for (const pluginName in this.servicesCache) {
                if (this.servicesCache[pluginName].includes(service.constructor)) {
                    const id = `${pluginName}:${service.constructor.name}`
                    return !this.store?.pluginBlacklist?.includes(pluginName)
                        && !this.store?.providerBlacklist?.includes(id)
                }
            }
            return true
        })
    }

    private async init () {
        try {
            await this.load()
        } catch (err) {
            console.error('Failed to load config, falling back to defaults:', err)
            this.loadFailed = true
            this._store = { version: LATEST_VERSION }
            this.store = new ConfigProxy(this._store, this.defaults)
            this.vault.setStore(this.store.vault)
            void this.platform.showMessageBox({
                type: 'error',
                message: this.translate.instant('Could not parse config file'),
                detail: err instanceof Error ? err.message : String(err),
                buttons: [this.translate.instant('OK')],
            }).catch(() => undefined)
        }
        this.ready.next(true)
        this.ready.complete()

        this.hostApp.configChangeBroadcast$.subscribe(async () => {
            try {
                await this.load()
                this.emitChange()
            } catch (err) {
                console.error('Failed to reload config after broadcast:', err)
            }
        })
    }

    private emitChange (): void {
        this.vault.setStore(this.store.vault)
        this.changed.next()
    }

    private migrate (config) {
        config.version ??= 0
        for (const { version, run } of CONFIG_MIGRATIONS) {
            if (config.version < version) {
                run(config)
                // Set the version only after the run succeeded, so a migration
                // that throws is re-attempted on the next boot instead of being
                // silently skipped.
                config.version = version
            }
        }
    }

    private async maybeDecryptConfig (store) {
        if (!store.encrypted) {
            return store
        }
        // eslint-disable-next-line @typescript-eslint/init-declarations
        let decryptedVault: Vault
        while (true) {
            try {
                const passphrase = await this.vault.getPassphrase()
                decryptedVault = await this.vault.decrypt(store.vault, passphrase)
                break
            } catch (e) {
                if (e.toString().includes('Vault unlock cancelled')) {
                    const cancelResult = await this.platform.showMessageBox({
                        type: 'warning',
                        message: this.translate.instant('Vault is locked'),
                        detail: this.translate.instant('The vault must be unlocked to load your configuration.'),
                        buttons: [
                            this.translate.instant('Try again'),
                            this.translate.instant('Quit'),
                        ],
                        defaultId: 0,
                        cancelId: 1,
                    })
                    if (cancelResult.response === 1) {
                        this.platform.quit()
                        return new Promise(() => undefined)
                    }
                    continue
                }
                let result = await this.platform.showMessageBox({
                    type: 'error',
                    message: this.translate.instant('Could not decrypt config'),
                    detail: e.toString(),
                    buttons: [
                        this.translate.instant('Try again'),
                        this.translate.instant('Erase config'),
                        this.translate.instant('Quit'),
                    ],
                    defaultId: 0,
                    cancelId: 2,
                })
                if (result.response === 2) {
                    this.platform.quit()
                    return new Promise(() => undefined)
                }
                if (result.response === 1) {
                    result = await this.platform.showMessageBox({
                        type: 'warning',
                        message: this.translate.instant('Are you sure?'),
                        detail: e.toString(),
                        buttons: [
                            this.translate.instant('Erase config'),
                            this.translate.instant('Quit'),
                        ],
                        defaultId: 1,
                        cancelId: 1,
                    })
                    if (result.response === 1) {
                        this.platform.quit()
                        return new Promise(() => undefined)
                    }
                    return {}
                }
            }
        }
        const decryptedConfig = decryptedVault.config && typeof decryptedVault.config === 'object'
            ? { ...decryptedVault.config }
            : {}
        delete decryptedConfig.vault
        delete decryptedConfig.encrypted
        return {
            ...decryptedConfig,
            vault: store.vault,
            encrypted: store.encrypted,
        }
    }

    private async maybeEncryptConfig (store) {
        if (!store.encrypted) {
            return store
        }
        const configCopy = { ...store }
        delete configCopy.vault
        delete configCopy.encrypted
        return {
            vault: await this.vault.encryptWithConfig(configCopy),
            encrypted: true,
        }
    }
}
