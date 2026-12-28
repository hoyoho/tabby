#!/usr/bin/env node
import path from 'node:path'
import * as url from 'node:url'
import { execFileSync } from 'node:child_process'
import * as vars from './vars.mjs'
import log from 'npmlog'

const repoRoot = path.resolve(url.fileURLToPath(new URL('.', import.meta.url)), '..')
const runNpm = (args, cwd) => {
    if (process.platform === 'win32') {
        execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'npm.cmd', ...args], { cwd, stdio: 'inherit' })
    } else {
        execFileSync('npm', args, { cwd, stdio: 'inherit' })
    }
}

for (const plugin of vars.allPackages) {
    log.info('bump', plugin)
    const pluginDir = path.join(repoRoot, plugin)
    runNpm(['--no-git-tag-version', 'version', vars.version], pluginDir)
    runNpm(['publish', '--tag', 'latest'], pluginDir)
}
