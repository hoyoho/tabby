import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'js-yaml'
import { writeFile } from 'atomically'


export const configPath = path.join(process.env.TABBY_CONFIG_DIRECTORY!, 'config.yaml')

let saveQueue: Promise<void> = Promise.resolve()

export function loadConfig (): any {
    if (fs.existsSync(configPath)) {
        const parsed = yaml.load(fs.readFileSync(configPath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed
        }
    }
    return {}
}

export async function saveConfig (content: string): Promise<void> {
    const parsed = yaml.load(content)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid config YAML: expected non-empty mapping object')
    }
    const writeOptions = process.platform === 'win32'
        ? { encoding: 'utf8' as const }
        : { encoding: 'utf8' as const, mode: 0o600 }
    const task = saveQueue.then(async () => {
        await writeFile(configPath, content, writeOptions)
        await writeFile(configPath + '.backup', content, writeOptions)
    })
    saveQueue = task.catch(() => undefined)
    return task
}
