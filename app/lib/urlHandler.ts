import { createParserConfig } from './cli'
import { parse as parseShellCommand } from 'shell-quote'

export function isTabbyURL (arg: string): boolean {
    return arg.toLowerCase().startsWith('tabby://')
}

export function parseTabbyURL (url: string, cwd: string = process.cwd()): any {
    try {
        if (!isTabbyURL(url)) {
            return null
        }

        // NOTE: the url host may be lowercased (xdg-open), need to use the original command
        const urlInstance = new URL(url)
        const command = urlInstance.host || urlInstance.pathname.replace(/^\/+/, '')
        const config = createParserConfig(cwd)
        const commandConfig = config.commands.find(cmd => {
            const primaryCommand = Array.isArray(cmd.command) ? cmd.command[0] : cmd.command
            return command.toLowerCase() === primaryCommand.split(/\s+/)[0].toLowerCase()
        })
        if (!commandConfig) {
            console.error(`Unknown command in tabby:// URL: ${command}`)
            return null
        }
        const primaryCommand = Array.isArray(commandConfig.command) ? commandConfig.command[0] : commandConfig.command
        const actualCommand = primaryCommand.split(/\s+/)[0]
        const argv: any = Object.assign(Object.create(null), {
            _: [actualCommand],
            fromURL: true,
        })
        for (const [optKey, optConfig] of Object.entries(commandConfig.options ?? {})) {
            if (optConfig.default !== undefined) {
                argv[optKey] = optConfig.default
            }
        }
        const aliasToKey = new Map<string, string>()
        for (const [optKey, optConfig] of Object.entries(commandConfig.options ?? {})) {
            if (optConfig.alias) {
                aliasToKey.set(optConfig.alias, optKey)
            }
        }
        for (const [key, value] of urlInstance.searchParams.entries()) {
            if (key === '_' || key === '__proto__' || key === 'constructor' || key === 'prototype') {
                continue
            }
            // Never allow external tabby:// URLs to silently request UAC elevation.
            if (actualCommand === 'open' && key.toLowerCase() === 'admin') {
                continue
            }
            const canonicalKey = aliasToKey.get(key) ?? key
            const hasOption = !!commandConfig.options && Object.prototype.hasOwnProperty.call(commandConfig.options, canonicalKey)
            const hasPositional = !!commandConfig.positionals && Object.prototype.hasOwnProperty.call(commandConfig.positionals, canonicalKey)
            const optionConfig = hasOption
                ? commandConfig.options![canonicalKey]
                : hasPositional
                    ? commandConfig.positionals![canonicalKey]
                    : undefined
            // Reject unknown query keys rather than injecting arbitrary properties into argv.
            if (!optionConfig) {
                continue
            }
            let parsedValue: any = value
            switch (optionConfig.type) {
                case 'boolean':
                    parsedValue = value === 'true' || value === ''
                    break
                case 'number':
                    parsedValue = parseInt(value, 10)
                    break
                case 'array':
                    parsedValue = parseShellCommand(value).filter(item => typeof item === 'string')
                    break
                case 'string':
                default:
                    parsedValue = value
                    break
            }
            argv[canonicalKey] = parsedValue
            if (optionConfig.alias) {
                argv[optionConfig.alias] = parsedValue
            }
        }

        console.log(`URL Handler - Safely parsed [${url}] to:`, JSON.stringify(argv))
        return argv
    } catch (e) {
        console.error('Failed to parse tabby:// URL:', e)
        return null
    }
}
