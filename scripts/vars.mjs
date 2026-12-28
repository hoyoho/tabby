import * as path from 'path'
import * as fs from 'fs'
import * as semver from 'semver'
import * as childProcess from 'child_process'

const rawArch = process.env.ARCH || process.arch
process.env.ARCH = rawArch === 'arm' ? 'armv7l' : rawArch === 'x86_64' ? 'x64' : rawArch

import * as url from 'url'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

const electronInfo = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../node_modules/electron/package.json')))

// `git describe --tags` outputs `<tag>-<N>-g<hash>` when commits exist after a tag,
// or `<tag>` directly on a tag (including prerelease tags like v1.2.3-beta.1).
const rawDescribe = childProcess.execSync('git describe --tags', { encoding: 'utf-8' }).trim().replace(/^v/, '')
const postTagMatch = /^(.*)-(\d+)-g[0-9a-f]+$/i.exec(rawDescribe)
const bumped = postTagMatch ? semver.inc(postTagMatch[1], 'prepatch') : null
export let version = bumped
    ? bumped.replace('-0', `-nightly.${process.env.REV ?? 0}`)
    : rawDescribe

const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../plugins.json'), 'utf8'))

export const builtinPlugins = manifest.builtin

export const packagesWithDocs = manifest.docs

export const allPackages = [
    ...builtinPlugins,
]

export const bundledModules = [
    '@angular',
    '@ng-bootstrap',
]
export const electronVersion = electronInfo.version
