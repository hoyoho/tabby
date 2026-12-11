#!/usr/bin/env node
import os from 'node:os'
import { promisify } from 'node:util'
import * as vars from './vars.mjs'
import log from 'npmlog'
import webpack from 'webpack'

const pluginConfigs = vars.allPackages.map(x => `../${x}/webpack.config.mjs`)
const appConfigs = [
    '../app/webpack.config.main.mjs',
    '../app/webpack.config.mjs',
]

const watch = process.argv.includes('--watch')
const watching = []

function exit () {
    for (const w of watching) {
        if (w) {
            w.close(() => {})
        }
    }
    process.exit(0)
}

async function compileConfig (configPath) {
    log.info('build', configPath)
    const cfg = (await import(configPath)).default()
    const stats = await promisify(webpack)(cfg)
    console.log(stats.toString({ colors: true, preset: 'minimal' }))
    if (stats.hasErrors()) {
        throw new Error(`${configPath} failed with webpack errors`)
    }
    log.info('build', `${configPath} ok`)
}

async function runPool (items, concurrency, worker) {
    let cursor = 0
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) {
            const index = cursor++
            await worker(items[index])
        }
    })
    await Promise.all(workers)
}

;(async () => {
    try {
        if (watch) {
            for (const c of [...pluginConfigs, ...appConfigs]) {
                log.info('build', c)
                const cfg = (await import(c)).default()
                log.info('build', `watching ${c} (incremental; Ctrl+C to stop)`)
                watching.push(webpack({ ...cfg, watch: true }, (err, stats) => {
                    if (err) {
                        log.error('build', err)
                        return
                    }
                    console.log(stats.toString({ colors: true, preset: 'minimal' }))
                    if (stats.hasErrors()) {
                        log.error('build', `${c} has errors`)
                    } else if (stats.compilation && stats.compilation.modules) {
                        log.info('build', `${c} rebuilt ok`)
                    }
                }))
            }
            process.on('SIGINT', exit)
            process.on('SIGTERM', exit)
            return
        }

        const requested = Number(process.env.BUILD_CONCURRENCY)
        const concurrency = Math.max(1, Math.min(Number.isFinite(requested) && requested > 0 ? requested : 4, os.cpus().length))
        log.info('build', `compiling ${pluginConfigs.length} plugins with concurrency=${concurrency}`)
        await runPool(pluginConfigs, concurrency, compileConfig)

        log.info('build', 'compiling app main and renderer bundles')
        await Promise.all(appConfigs.map(compileConfig))
    } catch (error) {
        log.error('build', String(error))
        process.exit(1)
    }
})()
