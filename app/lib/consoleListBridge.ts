import { EventEmitter } from 'events'
import { fileURLToPath } from 'url'
import type * as childProcess from 'child_process'
import type { UtilityProcess } from 'electron'

// Leave time for the reply before node-pty's own 5s timeout.
const CONSOLE_LIST_TIMEOUT_MS = 4000

export type ConsoleListRequester = (agentPath: string, pid: number, onResult: (pids: number[]) => void) => void

/** A missing reply must preserve node-pty's fallback to killing the shell. */
export async function runConsoleListProbe (pid: number, fork: () => UtilityProcess): Promise<number[]> {
    try {
        const helper = fork()
        return await new Promise<number[]>(resolve => {
            const timer = setTimeout(() => {
                resolve([pid])
                try {
                    helper.kill()
                } catch { /* already gone */ }
            }, CONSOLE_LIST_TIMEOUT_MS)

            helper.once('message', (pids: unknown) => {
                clearTimeout(timer)
                // An explicit empty list is valid when the shell has already exited.
                resolve(Array.isArray(pids) && pids.every(x => Number.isSafeInteger(x) && x > 0) ? pids : [pid])
            })
            helper.once('exit', () => {
                clearTimeout(timer)
                resolve([pid])
            })
        })
    } catch {
        return [pid]
    }
}

/**
 * Matches node-pty's `conpty_console_list_agent(.js)` fork target so other
 * `child_process.fork` callers pass through untouched.
 */
export function isConptyConsoleListAgentPath (modulePath: unknown): boolean {
    if (modulePath instanceof URL && modulePath.protocol !== 'file:') {
        return false
    }
    const raw = modulePath instanceof URL
        ? modulePath.pathname
        : typeof modulePath === 'string'
            ? modulePath
            : ''
    if (!raw) {
        return false
    }
    const normalized = raw.replace(/\\/g, '/')
    const lastSlash = normalized.lastIndexOf('/')
    const base = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized
    return base === 'conpty_console_list_agent' || base === 'conpty_console_list_agent.js'
}

/**
 * Intercepts `child_process.fork` calls targeting node-pty's Windows console
 * list agent inside the PTY host utilityProcess. Under Electron (`runAsNode:
 * false`), `child_process.fork` inside a utilityProcess launches a second full
 * Tabby instance; routing the probe to a main-process `utilityProcess.fork`
 * keeps `FreeConsole`/`AttachConsole` isolated without spawning a new window.
 */
export function installConsoleListForkIntercept (
    cpModule: { fork: typeof childProcess.fork },
    requestList: ConsoleListRequester,
): () => void {
    const originalFork = cpModule.fork

    cpModule.fork = function (
        modulePath: string | URL,
        args?: readonly string[] | childProcess.ForkOptions,
        options?: childProcess.ForkOptions,
    ): childProcess.ChildProcess {
        if (!isConptyConsoleListAgentPath(modulePath)) {
            return originalFork.call(cpModule, modulePath as any, args as any, options as any)
        }

        const agentPath = modulePath instanceof URL ? fileURLToPath(modulePath) : modulePath
        const argList = Array.isArray(args) ? args : []
        const pid = Number.parseInt(String(argList[0] ?? ''), 10)

        const emitter = new EventEmitter() as EventEmitter & { kill: () => boolean }
        let cancelled = false
        emitter.kill = () => {
            cancelled = true
            return true
        }

        if (!(pid > 0)) {
            setImmediate(() => {
                if (!cancelled) {
                    emitter.emit('message', { consoleProcessList: [] })
                }
            })
        } else {
            requestList(agentPath, pid, pids => {
                if (!cancelled) {
                    emitter.emit('message', { consoleProcessList: pids })
                }
            })
        }

        return emitter as unknown as childProcess.ChildProcess
    } as typeof childProcess.fork

    return () => {
        cpModule.fork = originalFork
    }
}
