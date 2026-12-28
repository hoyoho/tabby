#!/usr/bin/env node
import { rebuild } from '@electron/rebuild'
import * as path from 'path'
import * as vars from './vars.mjs'
import { stageBundledConpty } from './stage-conpty.mjs'

import * as url from 'url'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))

let lifecycles = []
let builds = []
for (let dir of ['app', 'tabby-core', 'tabby-local', 'tabby-ssh', 'tabby-terminal']) {
    const build = rebuild({
        buildPath: path.resolve(__dirname, '../' + dir),
        electronVersion: vars.electronVersion,
        arch: process.env.ARCH,
        force: true,
    })
    builds.push(build)
    lifecycles.push([build.lifecycle, dir])
}

console.info('Building against Electron', vars.electronVersion)

for (let [lc, dir] of lifecycles) {
    lc.on('module-found', name => {
        console.info('Rebuilding', dir + '/' + name)
    })
}

const results = await Promise.allSettled(builds)
const failed = results.filter(r => r.status === 'rejected')
if (failed.length) {
    for (const f of failed) {
        console.error(f.reason)
    }
    process.exit(1)
}

// node-gyp's clean step wiped node-pty's bundled conpty.dll + OpenConsole.exe out
// of build/Release, so put them back for the arch being built.
stageBundledConpty()
