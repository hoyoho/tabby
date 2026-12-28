import * as fs from 'mz/fs'
import * as path from 'path'
import { PluginInfo } from '../../tabby-core/src/api/mainProcess'
import { PLUGIN_BLACKLIST } from './pluginBlacklist'

const nodeModule = require('module') // eslint-disable-line @typescript-eslint/no-var-requires

const nodeRequire = global['require']

function normalizePath (p: string): string {
    const cygwinPrefix = '/cygdrive/'
    if (p.startsWith(cygwinPrefix)) {
        p = p.substring(cygwinPrefix.length).replace('/', '\\')
        p = p[0] + ':' + p.substring(1)
    }
    return p
}

let builtinPluginsPath = ''

const cachedBuiltinModules: Record<string, any> = Object.assign(Object.create(null), {
    '@angular/animations': require('@angular/animations'),
    '@angular/cdk/drag-drop': require('@angular/cdk/drag-drop'),
    '@angular/cdk/clipboard': require('@angular/cdk/clipboard'),
    '@angular/common': require('@angular/common'),
    '@angular/compiler': require('@angular/compiler'),
    '@angular/core': require('@angular/core'),
    '@angular/forms': require('@angular/forms'),
    '@angular/localize': require('@angular/localize'),
    '@angular/localize/init': require('@angular/localize/init'),
    '@angular/platform-browser': require('@angular/platform-browser'),
    '@angular/platform-browser/animations': require('@angular/platform-browser/animations'),
    '@angular/platform-browser-dynamic': require('@angular/platform-browser-dynamic'),
    '@ng-bootstrap/ng-bootstrap': require('@ng-bootstrap/ng-bootstrap'),
    'ngx-toastr': require('ngx-toastr'),
    rxjs: require('rxjs'),
    'rxjs/operators': require('rxjs/operators'),
    'zone.js/dist/zone.js': require('zone.js'),
    'zone.js': require('zone.js'),
})

const manifest = require('../../plugins.json') as { builtin: string[] }
const builtinModules = [
    ...Object.keys(cachedBuiltinModules),
    ...manifest.builtin,
]

const originalRequire = (global as any).require
;(global as any).require = function (query: string) {
    if (cachedBuiltinModules[query]) {
        return cachedBuiltinModules[query]
    }
    return originalRequire.apply(this, [query])
}

const originalModuleRequire = nodeModule.prototype.require
nodeModule.prototype.require = function (query: string) {
    if (cachedBuiltinModules[query]) {
        return cachedBuiltinModules[query]
    }
    return originalModuleRequire.call(this, query)
}

export type ProgressCallback = (current: number, total: number) => void

export function initModuleLookup (userPluginsPath: string, appPath: string): void {
    builtinPluginsPath = process.env.TABBY_DEV ? path.dirname(appPath) : path.join((process as any).resourcesPath, 'builtin-plugins')
    global['module'].paths.map((x: string) => nodeModule.globalPaths.push(normalizePath(x)))

    const paths = []
    paths.unshift(path.join(userPluginsPath, 'node_modules'))
    // Local plugins live next to node_modules rather than in it, because npm
    // prunes anything in its directory that is not declared in package.json
    // (see PluginManager). Listed first so a locally supplied copy wins over an
    // equally named npm install.
    paths.unshift(path.join(userPluginsPath, 'local'))
    paths.unshift(path.join(appPath, 'node_modules'))

    if (process.env.TABBY_DEV) {
        paths.unshift(path.dirname(appPath))
    }

    paths.unshift(builtinPluginsPath)
    // paths.unshift(path.join((process as any).resourcesPath, 'app.asar', 'node_modules'))
    if (process.env.TABBY_PLUGINS) {
        process.env.TABBY_PLUGINS.split(path.delimiter).map(x => paths.push(normalizePath(x)))
    }

    // Place Tabby's own module roots ahead of external NODE_PATH so built-in
    // plugins cannot be shadowed by arbitrary packages on NODE_PATH.
    process.env.NODE_PATH = [...paths, process.env.NODE_PATH].filter(Boolean).join(path.delimiter)
    nodeModule._initPaths()

    builtinModules.forEach(m => {
        if (!cachedBuiltinModules[m]) {
            try {
                cachedBuiltinModules[m] = nodeRequire(m)
            } catch (e) {
                console.warn(`Could not load builtin module ${m}:`, e)
            }
        }
    })
}

const PLUGIN_PREFIX = 'tabby-'
const LEGACY_PLUGIN_PREFIX = 'terminus-'

async function getCandidateLocationsInPluginDir (pluginDir: any): Promise<{ pluginDir: string, packageName: string }[]> {
    const candidateLocations: { pluginDir: string, packageName: string }[] = []

    if (await fs.exists(pluginDir)) {
        const pluginNames = await fs.readdir(pluginDir)
        if (await fs.exists(path.join(pluginDir, 'package.json'))) {
            const directName = path.basename(pluginDir)
            const parentBase = path.basename(path.dirname(pluginDir))
            const packageName = parentBase.startsWith('@') ? `${parentBase}/${directName}` : directName
            if ((directName.startsWith(PLUGIN_PREFIX) || directName.startsWith(LEGACY_PLUGIN_PREFIX)) && !PLUGIN_BLACKLIST.includes(packageName)) {
                candidateLocations.push({
                    pluginDir: parentBase.startsWith('@') ? path.dirname(path.dirname(pluginDir)) : path.dirname(pluginDir),
                    packageName,
                })
            }
        }

        const promises: Promise<unknown>[] = []

        const checkCandidate = (packageName: string): Promise<void> => {
            const baseName = packageName.includes('/') ? packageName.split('/')[1] : packageName
            if ((baseName.startsWith(PLUGIN_PREFIX) || baseName.startsWith(LEGACY_PLUGIN_PREFIX)) && !PLUGIN_BLACKLIST.includes(packageName)) {
                const pluginPath = path.join(pluginDir, packageName)
                const infoPath = path.join(pluginPath, 'package.json')
                return fs.exists(infoPath).then(result => {
                    if (result) {
                        candidateLocations.push({ pluginDir, packageName })
                    }
                })
            }
            return Promise.resolve()
        }

        for (const entryName of pluginNames) {
            if (entryName.startsWith('@')) {
                const scopeDir = path.join(pluginDir, entryName)
                promises.push(
                    fs.readdir(scopeDir)
                        .then(scopedNames => Promise.all(scopedNames.map(sub => checkCandidate(`${entryName}/${sub}`))))
                        .catch(() => undefined),
                )
            } else {
                promises.push(checkCandidate(entryName))
            }
        }

        await Promise.all(promises)
    }

    return candidateLocations
}

async function getPluginCandidateLocation (paths: any): Promise<{ pluginDir: string, packageName: string }[]> {
    const candidateLocationsPromises: Promise<{ pluginDir: string, packageName: string }[]>[] = []

    const processedPaths = []

    for (let pluginDir of paths) {
        if (processedPaths.includes(pluginDir)) {
            continue
        }
        processedPaths.push(pluginDir)

        pluginDir = normalizePath(pluginDir)

        candidateLocationsPromises.push(getCandidateLocationsInPluginDir(pluginDir))

    }

    const candidateLocations: { pluginDir: string, packageName: string }[] = []
    for (const pluginCandidateLocations of await Promise.all(candidateLocationsPromises)) {
        candidateLocations.push(...pluginCandidateLocations)
    }

    return candidateLocations
}

async function parsePluginInfo (pluginDir: string, packageName: string): Promise<PluginInfo|null> {
    const pluginPath = path.join(pluginDir, packageName)
    const infoPath = path.join(pluginPath, 'package.json')

    const baseName = packageName.includes('/') ? packageName.split('/')[1] : packageName
    const name = baseName.startsWith(PLUGIN_PREFIX) ? baseName.substring(PLUGIN_PREFIX.length) : baseName.substring(LEGACY_PLUGIN_PREFIX.length)

    try {
        const info = JSON.parse(await fs.readFile(infoPath, { encoding: 'utf-8' }))

        if (!info.keywords || !(info.keywords.includes('terminus-plugin') || info.keywords.includes('terminus-builtin-plugin') || info.keywords.includes('tabby-plugin') || info.keywords.includes('tabby-builtin-plugin'))) {
            return null
        }

        const rawAuthor = info.author
        const author = (rawAuthor && typeof rawAuthor === 'object' ? rawAuthor.name : rawAuthor) ?? ''

        console.log(`Found ${name} in ${pluginDir}`)

        return {
            name: name,
            packageName: packageName,
            isBuiltin: pluginDir === builtinPluginsPath,
            isLegacy: info.keywords.includes('terminus-plugin') || info.keywords.includes('terminus-builtin-plugin'),
            version: info.version,
            description: info.description,
            author,
            path: pluginPath,
            info,
        }
    } catch (error) {
        console.error('Cannot load package info for', packageName)
        return null
    }
}

export async function findPlugins (): Promise<PluginInfo[]> {
    const paths = nodeModule.globalPaths
    let foundPlugins: PluginInfo[] = []

    const candidateLocations: { pluginDir: string, packageName: string }[] = await getPluginCandidateLocation(paths)

    const builtinShortNames = new Set(
        manifest.builtin.map(pkg => {
            const base = pkg.includes('/') ? pkg.split('/')[1] : pkg
            return base.startsWith(PLUGIN_PREFIX) ? base.substring(PLUGIN_PREFIX.length) : base
        }),
    )

    const foundPluginsPromises: Promise<PluginInfo|null>[] = []
    for (const { pluginDir, packageName } of candidateLocations) {
        const baseName = packageName.includes('/') ? packageName.split('/')[1] : packageName
        const shortName = baseName.startsWith(PLUGIN_PREFIX)
            ? baseName.substring(PLUGIN_PREFIX.length)
            : baseName.substring(LEGACY_PLUGIN_PREFIX.length)

        if ((builtinModules.includes(packageName) || builtinShortNames.has(shortName)) && pluginDir !== builtinPluginsPath) {
            continue
        }

        foundPluginsPromises.push(parsePluginInfo(pluginDir, packageName))
    }

    for (const pluginInfo of await Promise.all(foundPluginsPromises)) {
        if (pluginInfo) {
            const existing = foundPlugins.find(x => x.name === pluginInfo.name)
            if (existing) {
                if (existing.isLegacy) {
                    console.info(`Plugin ${pluginInfo.packageName} already exists, overriding`)
                    foundPlugins = foundPlugins.filter(x => x.name !== pluginInfo.name)
                } else {
                    console.info(`Plugin ${pluginInfo.packageName} already exists, skipping`)
                    continue
                }
            }

            foundPlugins.push(pluginInfo)
        }
    }

    foundPlugins.sort((a, b) => {
        if (a.isBuiltin !== b.isBuiltin) {
            return a.isBuiltin ? -1 : 1
        }
        return a.name.localeCompare(b.name)
    })
    return foundPlugins
}

export async function loadPlugins (foundPlugins: PluginInfo[], progress: ProgressCallback): Promise<any[]> {
    const plugins: any[] = []
    const pluginsPromises: Promise<any>[] = []

    let index = 0
    const setProgress = function () {
        index++
        progress(index, foundPlugins.length)
    }

    progress(0, 1)
    for (const foundPlugin of foundPlugins) {
        pluginsPromises.push(new Promise(x => {
            try {
                console.info(`Loading ${foundPlugin.name}: ${nodeRequire.resolve(foundPlugin.path)}`)
                const packageModule = nodeRequire(foundPlugin.path)
                if (foundPlugin.packageName.startsWith('tabby-')) {
                    cachedBuiltinModules[foundPlugin.packageName.replace('tabby-', 'terminus-')] = packageModule
                }
                const pluginModule = packageModule.default.forRoot ? packageModule.default.forRoot() : packageModule.default
                pluginModule.pluginName = foundPlugin.name
                pluginModule.bootstrap = packageModule.bootstrap
                plugins.push(pluginModule)
            } catch (error) {
                console.error(`Could not load ${foundPlugin.name}:`, error)
            }
            setProgress()
            setTimeout(x, 50)
        }))
    }
    await Promise.all(pluginsPromises)

    progress(1, 1)
    return plugins
}
