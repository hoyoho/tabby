#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import url from 'node:url'

const __dirname = path.dirname(url.fileURLToPath(import.meta.url))
const testsDir = path.resolve(__dirname, '../tests')

const testFiles = fs.readdirSync(testsDir)
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => path.join('tests', name))

if (!testFiles.length) {
    console.error('No *.test.mjs files found under tests/')
    process.exit(1)
}

const result = spawnSync(
    process.execPath,
    ['--experimental-transform-types', '--test', ...testFiles],
    {
        cwd: path.resolve(__dirname, '..'),
        stdio: 'inherit',
    },
)

process.exit(result.status ?? 1)
