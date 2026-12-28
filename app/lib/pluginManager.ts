import * as fs from 'fs'
import * as path from 'path'
import Arborist from '@npmcli/arborist'

import { loadConfig } from './config'
import { getArboristNetworkOptions } from './proxy'

/** Plugins installed from npm. npm owns this directory: it prunes anything not declared in `package.json`. */
const NPM_PLUGINS_DIR = 'node_modules'
/** User-supplied plugins. Kept outside npm's directory so installs can never prune them. */
const LOCAL_PLUGINS_DIR = 'local'

const PLUGIN_PACKAGE_PREFIXES = ['tabby-', 'terminus-']
const SAFE_PLUGIN_NAME_RE = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i
const SAFE_VERSION_RE = /^[0-9a-zA-Z._+^~>=<*-]+$/

function assertValidPluginName (name: string): void {
    if (typeof name !== 'string' || !SAFE_PLUGIN_NAME_RE.test(name) || name.includes('..')) {
        throw new Error(`Invalid plugin package name: ${String(name)}`)
    }
    const baseName = name.includes('/') ? name.split('/')[1] : name
    if (!PLUGIN_PACKAGE_PREFIXES.some(prefix => baseName.startsWith(prefix))) {
        throw new Error(`Unsupported plugin package prefix: ${name}`)
    }
}

function assertValidVersion (version: string): void {
    if (typeof version !== 'string' || !SAFE_VERSION_RE.test(version)) {
        throw new Error(`Invalid plugin version: ${String(version)}`)
    }
}

// Arborist is npm's own install engine, used in-process so we don't have to bundle the 18 MB npm CLI
// and run it via ELECTRON_RUN_AS_NODE. reify() resolves and installs the full dependency tree.
export class PluginManager {
    private opQueue: Promise<void> = Promise.resolve()

    private enqueue (fn: () => Promise<void>): Promise<void> {
        const task = this.opQueue.then(fn)
        this.opQueue = task.catch(() => undefined)
        return task
    }

    async install (targetPath: string, name: string, version: string): Promise<void> {
        assertValidPluginName(name)
        assertValidVersion(version)
        return this.enqueue(async () => {
            this.adoptLocalPlugins(targetPath)
            const arborist = await this.arborist(targetPath)
            await arborist.reify({ add: [`${name}@${version}`] })
        })
    }

    async uninstall (targetPath: string, name: string): Promise<void> {
        assertValidPluginName(name)
        // A local plugin is a copy of ours, not an npm package: the directory is
        // the whole install, so removing it is the entire job.
        const localRoot = path.resolve(targetPath, LOCAL_PLUGINS_DIR)
        const localPath = path.resolve(localRoot, name)
        const relLocal = path.relative(localRoot, localPath)
        if (!relLocal || relLocal.startsWith('..') || path.isAbsolute(relLocal)) {
            throw new Error(`Invalid plugin path: ${name}`)
        }
        const npmRoot = path.resolve(targetPath, NPM_PLUGINS_DIR)
        const npmPath = path.resolve(npmRoot, name)
        const relNpm = path.relative(npmRoot, npmPath)
        if (!relNpm || relNpm.startsWith('..') || path.isAbsolute(relNpm)) {
            throw new Error(`Invalid plugin path: ${name}`)
        }
        return this.enqueue(async () => {
            // Adopt any legacy local plugin still sitting under node_modules
            // before checking localPath / declaredDependencies so it can be removed.
            this.adoptLocalPlugins(targetPath)

            if (fs.existsSync(localPath)) {
                fs.rmSync(localPath, { recursive: true, force: true })
            }

            if (this.declaredDependencies(targetPath).has(name) || this.lockfilePackages(targetPath).has(name)) {
                // npm-managed plugins are uninstalled through npm, so that the entry in
                // package.json and package-lock.json goes away along with the files.
                const arborist = await this.arborist(targetPath)
                await arborist.reify({ rm: [name] })
            }

            // If an undeclared duplicate copy remained under node_modules (e.g.
            // when both local/ and node_modules/ existed), remove it cleanly.
            if (fs.existsSync(npmPath)) {
                fs.rmSync(npmPath, { recursive: true, force: true })
            }
        })
    }

    /** npm, set up for the plugin tree — used for every operation that has to stay in sync with package.json. */
    private async arborist (targetPath: string): Promise<Arborist> {
        return new Arborist({
            path: targetPath,
            save: true,
            audit: false,
            fund: false,
            ignoreScripts: true,
            ...await getArboristNetworkOptions(loadConfig()),
        })
    }

    /**
     * Moves plugins that npm does not know about out of its directory, into `local`.
     *
     * npm treats every package missing from `plugins/package.json` as extraneous
     * and deletes it on the next reify(), which would silently take local plugins
     * down with any install or upgrade. Adoption keeps the two plugin sources in
     * their own directories: npm manages `node_modules`, we manage `local`.
     *
     * Throws when a plugin cannot be moved, rather than letting the install delete it.
     */
    private adoptLocalPlugins (targetPath: string): void {
        const nodeModules = path.join(targetPath, NPM_PLUGINS_DIR)
        if (!fs.existsSync(nodeModules)) {
            return
        }

        const declared = this.declaredDependencies(targetPath)
        const npmManaged = this.lockfilePackages(targetPath)
        const candidates: string[] = []
        for (const entry of fs.readdirSync(nodeModules)) {
            if (entry.startsWith('@')) {
                const scopeDir = path.join(nodeModules, entry)
                try {
                    if (fs.statSync(scopeDir).isDirectory()) {
                        for (const sub of fs.readdirSync(scopeDir)) {
                            candidates.push(`${entry}/${sub}`)
                        }
                    }
                } catch { /* ignore broken symlinks */ }
            } else {
                candidates.push(entry)
            }
        }

        for (const name of candidates) {
            const baseName = name.includes('/') ? name.split('/')[1] : name
            if (declared.has(name) || npmManaged.has(name) || !PLUGIN_PACKAGE_PREFIXES.some(p => baseName.startsWith(p))) {
                continue
            }

            const source = path.join(nodeModules, name)
            if (!fs.existsSync(path.join(source, 'package.json'))) {
                continue
            }

            const destination = path.join(targetPath, LOCAL_PLUGINS_DIR, name)
            if (fs.existsSync(destination)) {
                console.warn(`Plugin ${name} is present in both ${NPM_PLUGINS_DIR} and ${LOCAL_PLUGINS_DIR}; keeping the ${LOCAL_PLUGINS_DIR} copy`)
                continue
            }

            fs.mkdirSync(path.dirname(destination), { recursive: true })
            try {
                fs.renameSync(source, destination)
                console.info(`Moved local plugin ${name} to ${LOCAL_PLUGINS_DIR}`)
            } catch (error) {
                throw new Error(`Cannot move local plugin "${name}" to ${destination}: ${error.message}. Move it there manually and retry.`)
            }
        }
    }

    /** Names npm is told to install, i.e. everything it is allowed to prune. */
    private declaredDependencies (targetPath: string): Set<string> {
        const packageJsonPath = path.join(targetPath, 'package.json')
        if (!fs.existsSync(packageJsonPath)) {
            return new Set()
        }
        try {
            const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
            return new Set(Object.keys({ ...pkg?.dependencies, ...pkg?.optionalDependencies }))
        } catch {
            return new Set()
        }
    }

    /** Top-level packages recorded in package-lock.json (including transitive npm dependencies). */
    private lockfilePackages (targetPath: string): Set<string> {
        const lockPath = path.join(targetPath, 'package-lock.json')
        const names = new Set<string>()
        if (!fs.existsSync(lockPath)) {
            return names
        }
        try {
            const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
            if (lock?.packages && typeof lock.packages === 'object') {
                for (const key of Object.keys(lock.packages)) {
                    if (key.startsWith('node_modules/')) {
                        const pkgName = key.slice('node_modules/'.length)
                        if (!pkgName.includes('/node_modules/')) {
                            names.add(pkgName)
                        }
                    }
                }
            }
            if (lock?.dependencies && typeof lock.dependencies === 'object') {
                for (const dep of Object.keys(lock.dependencies)) {
                    names.add(dep)
                }
            }
        } catch { /* ignore malformed lockfiles */ }
        return names
    }
}

export const pluginManager = new PluginManager()
