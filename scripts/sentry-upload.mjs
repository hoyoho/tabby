#!/usr/bin/env node
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import * as vars from './vars.mjs'

const sentryCli = process.platform === 'win32' ? 'node_modules\\.bin\\sentry-cli.cmd' : 'sentry-cli'
const run = (cmd, args) => {
    if (process.platform === 'win32' && cmd.endsWith('.cmd')) {
        execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', cmd, ...args], { stdio: 'inherit' })
    } else {
        execFileSync(cmd, args, { stdio: 'inherit' })
    }
}

run(sentryCli, ['releases', 'new', vars.version])

if (process.platform === 'darwin') {
    for (const nativePath of [
        'app/node_modules/@serialport/bindings-cpp/build/Release/bindings.node',
        'app/node_modules/node-pty/build/Release/pty.node',
        'app/node_modules/fontmanager-redux/build/Release/fontmanager.node',
        'app/node_modules/macos-native-processlist/build/Release/native.node',
    ]) {
        if (fs.existsSync(nativePath)) {
            run('dsymutil', [nativePath])
        }
    }
}

run(sentryCli, ['upload-dif', 'app/node_modules'])
run(sentryCli, ['releases', 'set-commits', '--auto', vars.version])
for (const p of vars.builtinPlugins) {
    run(sentryCli, ['releases', 'files', vars.version, 'upload-sourcemaps', `${p}/dist`, '-u', `${p}/dist/`, '-d', `${process.platform}-${p}`])
}
