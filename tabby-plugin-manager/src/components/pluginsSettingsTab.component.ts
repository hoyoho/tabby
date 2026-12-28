/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import * as path from 'path'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import { BehaviorSubject, Observable, Subject, debounceTime, distinctUntilChanged, first, tap, switchMap, map, takeUntil, shareReplay } from 'rxjs'
import semverGt from 'semver/functions/gt'
import semverValid from 'semver/functions/valid'

import { Component, HostBinding, Input, OnDestroy } from '@angular/core'
import { ConfigService, PlatformService, PluginInfo, TranslateService } from 'tabby-core'
import { ElectronService } from 'tabby-electron'
import { PluginManagerService } from '../services/pluginManager.service'

enum BusyState { Installing = 'Installing', Uninstalling = 'Uninstalling' }

const FORCE_ENABLE = ['tabby-core', 'tabby-settings', 'tabby-electron', 'tabby-plugin-manager']

_('Search plugins')
_('Add local plugin')
_('Select plugin folder')

/** @hidden */
@Component({
    templateUrl: './pluginsSettingsTab.component.pug',
    styleUrls: ['./pluginsSettingsTab.component.scss'],
})
export class PluginsSettingsTabComponent implements OnDestroy {
    BusyState = BusyState
    @Input() availablePlugins$: Observable<PluginInfo[]>
    @Input() availablePluginsQuery$ = new BehaviorSubject<string>('')
    @Input() availablePluginsReady = false
    @Input() installedPluginsQuery$ = new BehaviorSubject<string>('')
    @Input() knownUpgrades: Record<string, PluginInfo|null> = {}
    @Input() busy = new Map<string, BusyState>()
    @Input() erroredPlugin: string
    @Input() errorMessage: string

    @HostBinding('class.content-box') true

    installedPlugins$: PluginInfo[] = []
    installedFilter = ''
    availableFilter = ''
    private destroyed$ = new Subject<void>()

    constructor (
        private config: ConfigService,
        private platform: PlatformService,
        private translate: TranslateService,
        private electron: ElectronService,
        public pluginManager: PluginManagerService,
    ) {
    }

    ngOnInit () {
        this.availablePlugins$ = this.availablePluginsQuery$
            .asObservable()
            .pipe(
                debounceTime(200),
                distinctUntilChanged(),
                switchMap(query => {
                    this.availablePluginsReady = false
                    return this.pluginManager.listAvailable(query).pipe(tap(() => {
                        this.availablePluginsReady = true
                    }))
                }),
                takeUntil(this.destroyed$),
                shareReplay(1),
            )
        this.availablePlugins$.pipe(
            first(),
            takeUntil(this.destroyed$),
            map((plugins: PluginInfo[]) => {
                return [...plugins].sort((a, b) => a.name.localeCompare(b.name))
            }),
        ).subscribe(available => {
            const localPluginsRoot = path.resolve(this.pluginManager.userPluginsPath, 'local')
            for (const plugin of this.pluginManager.installedPlugins) {
                const rel = plugin.path ? path.relative(localPluginsRoot, path.resolve(plugin.path)) : ''
                const isLocal = !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
                if (plugin.isBuiltin || isLocal) {
                    this.knownUpgrades[plugin.name] = null
                    continue
                }
                this.knownUpgrades[plugin.name] = available.find(x =>
                    x.packageName === plugin.packageName &&
                    !!semverValid(x.version) &&
                    !!semverValid(plugin.version) &&
                    semverGt(x.version, plugin.version),
                ) ?? null
            }
        })

        this.installedPluginsQuery$
            .asObservable()
            .pipe(
                debounceTime(200),
                distinctUntilChanged(),
                switchMap(query => {
                    return this.pluginManager.listInstalled(query)
                }),
                takeUntil(this.destroyed$),
            ).subscribe(plugin => {
                this.installedPlugins$ = plugin
            })
    }

    ngOnDestroy (): void {
        this.destroyed$.next()
        this.destroyed$.complete()
    }

    private refreshInstalledList (): void {
        this.pluginManager.listInstalled(this.installedPluginsQuery$.value)
            .pipe(first(), takeUntil(this.destroyed$))
            .subscribe(plugins => {
                this.installedPlugins$ = plugins
            })
    }

    openPluginsFolder (): void {
        this.platform.openPath(this.pluginManager.userPluginsPath)
    }

    async addLocalPlugin (): Promise<void> {
        const result = await this.electron.dialog.showOpenDialog({
            title: this.translate.instant('Select plugin folder'),
            properties: ['openDirectory', 'showHiddenFiles'],
        })
        if (result.canceled || !result.filePaths.length) {
            return
        }
        try {
            const plugin = this.pluginManager.addLocalPlugin(result.filePaths[0])
            this.erroredPlugin = ''
            this.errorMessage = ''
            this.refreshInstalledList()
            console.info('Added local plugin', plugin.name)
            this.config.requestRestart()
        } catch (err) {
            console.error('Error adding local plugin', err)
            this.erroredPlugin = 'local plugin'
            this.errorMessage = (err as Error).message
        }
    }

    searchAvailable (query: string) {
        this.availablePluginsQuery$.next(query)
    }

    searchInstalled (query: string) {
        this.installedPluginsQuery$.next(query)
    }

    isAlreadyInstalled (plugin: PluginInfo): boolean {
        return this.pluginManager.installedPlugins.some(x => x.name === plugin.name)
    }

    async installPlugin (plugin: PluginInfo): Promise<void> {
        this.busy.set(plugin.name, BusyState.Installing)
        try {
            await this.pluginManager.installPlugin(plugin)
            this.busy.delete(plugin.name)
            this.refreshInstalledList()
            this.config.requestRestart()
        } catch (err) {
            console.error('Error installing plugin', plugin.name, err)
            this.erroredPlugin = plugin.name
            this.errorMessage = err instanceof Error ? err.message : String(err)
            this.busy.delete(plugin.name)
            throw err
        }
    }

    async uninstallPlugin (plugin: PluginInfo): Promise<void> {
        this.busy.set(plugin.name, BusyState.Uninstalling)
        try {
            await this.pluginManager.uninstallPlugin(plugin)
            this.busy.delete(plugin.name)
            this.refreshInstalledList()
            this.config.requestRestart()
        } catch (err) {
            console.error('Error uninstalling plugin', plugin.name, err)
            this.erroredPlugin = plugin.name
            this.errorMessage = err instanceof Error ? err.message : String(err)
            this.busy.delete(plugin.name)
            throw err
        }
    }

    async upgradePlugin (plugin: PluginInfo): Promise<void> {
        await this.installPlugin(this.knownUpgrades[plugin.name]!)
        this.knownUpgrades[plugin.name] = null
    }

    showPluginInfo (plugin: PluginInfo) {
        this.platform.openExternal('https://www.npmjs.com/package/' + plugin.packageName)
    }

    showPluginHomepage (plugin: PluginInfo) {
        if (!plugin.homepage) {
            return
        }
        try {
            const parsed = new URL(plugin.homepage)
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                this.platform.openExternal(parsed.href)
            }
        } catch {
            // Ignore malformed or non-HTTP(S) homepage URLs
        }
    }

    isPluginEnabled (plugin: PluginInfo) {
        return !this.config.store.pluginBlacklist.includes(plugin.name)
    }

    canDisablePlugin (plugin: PluginInfo) {
        return !FORCE_ENABLE.includes(plugin.packageName)
    }

    togglePlugin (plugin: PluginInfo) {
        if (this.isPluginEnabled(plugin)) {
            this.disablePlugin(plugin)
        } else {
            this.enablePlugin(plugin)
        }
    }

    enablePlugin (plugin: PluginInfo) {
        this.config.store.pluginBlacklist = this.config.store.pluginBlacklist.filter(x => x !== plugin.name)
        this.config.save()
        this.config.requestRestart()
    }

    disablePlugin (plugin: PluginInfo) {
        this.config.store.pluginBlacklist = [...this.config.store.pluginBlacklist, plugin.name]
        this.config.save()
        this.config.requestRestart()
    }
}
