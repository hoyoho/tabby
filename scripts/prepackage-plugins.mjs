#!/usr/bin/env node
import { rebuild } from '@electron/rebuild'
import sh from 'shelljs'
import path from 'node:path'
import fs from 'node:fs'
import * as vars from './vars.mjs'
import log from 'npmlog'

import * as url from 'url'
const __dirname = url.fileURLToPath(new URL('.', import.meta.url))


sh.config.fatal = true

const repoRoot = path.resolve(__dirname, '..')
const target = path.resolve(repoRoot, 'builtin-plugins')
fs.mkdirSync(target, { recursive: true })
fs.writeFileSync(path.join(target, 'package.json'), '{}')

const targetArch = process.env.ARCH

try {
    for (const plugin of vars.builtinPlugins) {
        log.info('install', plugin)
        const srcDir = path.join(repoRoot, plugin)
        const destDir = path.join(target, plugin)
        fs.rmSync(destDir, { recursive: true, force: true })
        fs.cpSync(srcDir, destDir, {
            recursive: true,
            filter: src => path.basename(src) !== 'node_modules',
        })
        sh.cd(destDir)
        const frozenFlag = fs.existsSync(path.join(destDir, 'yarn.lock')) ? ' --frozen-lockfile' : ''
        sh.exec(`yarn install --force --production${frozenFlag}`, { fatal: true })

        log.info('rebuild', 'native')
        if (fs.existsSync(path.join(destDir, 'node_modules'))) {
            await rebuild({
                buildPath: destDir,
                electronVersion: vars.electronVersion,
                arch: targetArch,
                force: true,
                useCache: false,
            })
        }
    }
} finally {
    fs.rmSync(path.join(target, 'package.json'), { force: true })
}
