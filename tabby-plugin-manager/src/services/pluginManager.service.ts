import { compare as semverCompare, valid as semverValid } from 'semver'
import { Observable, from, forkJoin, map, of, catchError } from 'rxjs'
import { Injectable, Inject } from '@angular/core'
import { Logger, LogService, PlatformService, BOOTSTRAP_DATA, BootstrapData, PluginInfo, PLUGIN_BLACKLIST } from 'tabby-core'
import * as fs from 'fs'
import * as path from 'path'

const OFFICIAL_NPM_ACCOUNT = 'eugenepankov'


@Injectable({ providedIn: 'root' })
export class PluginManagerService {
    logger: Logger
    userPluginsPath: string
    installedPlugins: PluginInfo[]

    private constructor (
        log: LogService,
        private platform: PlatformService,
        @Inject(BOOTSTRAP_DATA) bootstrapData: BootstrapData,
    ) {
        this.logger = log.create('pluginManager')
        this.installedPlugins = [...bootstrapData.installedPlugins]
        this.installedPlugins.sort((a, b) => a.name.localeCompare(b.name))
        this.userPluginsPath = bootstrapData.userPluginsPath
    }

    listAvailable (query?: string): Observable<PluginInfo[]> {
        return forkJoin(
            this._listAvailableInternal('tabby-', 'tabby-plugin', query),
            this._listAvailableInternal('terminus-', 'terminus-plugin', query),
        ).pipe(
            map(x => x.reduce((a, b) => a.concat(b), [])),
            map(x => {
                const names = new Set<string>()
                return x.filter(item => {
                    if (names.has(item.name)) {
                        return false
                    }
                    names.add(item.name)
                    return true
                })
            }),
            map(x => x.sort((a, b) => b.searchScore! - a.searchScore!)),
        )
    }

    listInstalled (query: string): Observable<PluginInfo[]> {
        return of(this.installedPlugins.filter(x=>x.name.includes(query)))
    }

    _listAvailableInternal (namePrefix: string, keyword: string, query = ''): Observable<PluginInfo[]> {
        const searchText = encodeURIComponent(query ? `keywords:${keyword} ${query}` : `keywords:${keyword}`)
        return from(
            fetch(`https://registry.npmjs.com/-/v1/search?text=${searchText}&size=250`).then(r => {
                if (!r.ok) {
                    throw new Error(`plugin registry returned ${r.status} ${r.statusText}`)
                }
                return r.json()
            }),
        ).pipe(
            map(response => (Array.isArray(response?.objects) ? response.objects : [])
                .filter(item => item?.package?.name && !item.package.keywords?.includes('tabby-dummy-transition-plugin'))
                .map(item => ({
                    name: item.package.name.substring(namePrefix.length),
                    packageName: item.package.name,
                    description: item.package.description,
                    version: item.package.version,
                    homepage: item.package.links?.homepage,
                    author: item.package.maintainers?.[0]?.username,
                    isOfficial: item.package.publisher?.username === OFFICIAL_NPM_ACCOUNT,
                    searchScore: item.searchScore,
                })),
            ),
            map(plugins => plugins.filter(x => x.packageName.startsWith(namePrefix))),
            map(plugins => plugins.filter(x => !PLUGIN_BLACKLIST.includes(x.packageName) && !!semverValid(x.version))),
            map(plugins => {
                const mapping: Record<string, PluginInfo[]> = {}
                for (const p of plugins) {
                    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                    mapping[p.name] ??= []
                    mapping[p.name].push(p)
                }
                return Object.values(mapping).map(list => {
                    list.sort((a, b) => -semverCompare(a.version, b.version))
                    return list[0]
                })
            }),
            map(plugins => plugins.sort((a, b) => a.name.localeCompare(b.name))),
            // The registry is a remote third-party service: a timeout, an
            // offline machine or a non-JSON body must degrade to "no plugins
            // found", never to an unhandled error that kills the stream and
            // surfaces in the global error handler.
            catchError(error => {
                this.logger.warn(`Could not fetch the plugin registry: ${error.message ?? error}`)
                return of([])
            }),
        )
    }

    async installPlugin (plugin: PluginInfo): Promise<void> {
        if (!/^(?:@[a-z0-9._-]+\/)?(?:tabby|terminus)-[a-z0-9._-]+$/.test(plugin.packageName) || plugin.packageName.includes('..') || PLUGIN_BLACKLIST.includes(plugin.packageName)) {
            throw new Error(`Refusing to install disallowed package: ${plugin.packageName}`)
        }
        if (!semverValid(plugin.version)) {
            throw new Error(`Refusing to install package with invalid version: ${plugin.version}`)
        }
        try {
            await this.platform.installPlugin(plugin.packageName, plugin.version)
            this.installedPlugins = this.installedPlugins.filter(x => x.packageName !== plugin.packageName)
            this.installedPlugins.push(plugin)
        } catch (err) {
            this.logger.error(err)
            throw err
        }
    }

    async uninstallPlugin (plugin: PluginInfo): Promise<void> {
        try {
            await this.platform.uninstallPlugin(plugin.packageName)
            this.installedPlugins = this.installedPlugins.filter(x => x.packageName !== plugin.packageName)
        } catch (err) {
            this.logger.error(err)
            throw err
        }
    }

    /**
     * Copies a local plugin folder into the user plugins directory, so Tabby's
     * plugin discovery picks it up on the next boot. The install is a
     * standalone copy: the source folder can be moved or deleted afterwards
     * without affecting the installed plugin.
     *
     * The copy goes to `plugins/local`, not `plugins/node_modules`: the latter
     * belongs to npm, which deletes anything it has not installed itself — an
     * install or upgrade of any other plugin would otherwise wipe local plugins.
     *
     * @throws when the folder is not a valid Tabby plugin
     */
    addLocalPlugin (pluginDir: string): PluginInfo {
        const pkgPath = path.join(pluginDir, 'package.json')
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))

        const keywords: string[] = pkg.keywords ?? []
        if (!keywords.some(k => k === 'tabby-plugin' || k === 'tabby-builtin-plugin' || k === 'terminus-plugin' || k === 'terminus-builtin-plugin')) {
            throw new Error(`"${pkg.name ?? pluginDir}" is not a Tabby plugin: missing the "tabby-plugin" keyword in package.json`)
        }

        const pkgName = typeof pkg.name === 'string' ? pkg.name : ''
        if (!/^(?:@[a-z0-9._-]+\/)?(?:tabby|terminus)-[a-z0-9._-]+$/.test(pkgName) || pkgName.includes('..')) {
            throw new Error(`Invalid plugin package name: "${pkgName}"`)
        }
        if (PLUGIN_BLACKLIST.includes(pkgName)) {
            throw new Error(`Refusing to install blacklisted plugin: "${pkgName}"`)
        }
        const baseName = pkgName.includes('/') ? pkgName.split('/')[1] : pkgName
        const prefix = baseName.startsWith('tabby-') ? 'tabby-' : 'terminus-'

        const localRoot = path.resolve(this.userPluginsPath, 'local')
        const targetPath = path.resolve(localRoot, pkgName)
        const relTarget = path.relative(localRoot, targetPath)
        if (!relTarget || relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
            throw new Error(`Invalid plugin install path for "${pkgName}"`)
        }
        if (fs.existsSync(targetPath)) {
            throw new Error(`Plugin "${pkgName}" is already installed at ${targetPath}`)
        }

        fs.mkdirSync(path.dirname(targetPath), { recursive: true })
        try {
            fs.cpSync(pluginDir, targetPath, {
                recursive: true,
                filter: (src) => {
                    const rel = path.relative(pluginDir, src)
                    if (!rel) {
                        return true
                    }
                    const segments = rel.split(path.sep)
                    if (segments.some(s => s === 'node_modules' || s === '.git')) {
                        return false
                    }
                    // Refuse copying symlinks that could escape the plugin directory.
                    try {
                        return !fs.lstatSync(src).isSymbolicLink()
                    } catch {
                        return false
                    }
                },
            })
        } catch (err) {
            try {
                fs.rmSync(targetPath, { recursive: true, force: true })
            } catch { /* ignore cleanup errors */ }
            throw err
        }

        const plugin: PluginInfo = {
            name: baseName.substring(prefix.length),
            packageName: pkgName,
            isBuiltin: false,
            isLegacy: prefix === 'terminus-',
            version: pkg.version,
            description: pkg.description,
            author: (typeof pkg.author === 'string' ? pkg.author : pkg.author?.name) ?? '',
            path: targetPath,
            info: pkg,
        }
        this.installedPlugins.push(plugin)
        this.installedPlugins.sort((a, b) => a.name.localeCompare(b.name))
        return plugin
    }
}
