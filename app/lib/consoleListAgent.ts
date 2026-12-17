import { createRequire } from 'module'

function loadProbe (agentPath: string): (pid: number) => number[] {
    try {
        const ptyRequire = createRequire(agentPath)
        const utils = ptyRequire('./utils')
        return utils.loadNativeModule('conpty_console_list').module.getConsoleProcessList
    } catch {
        // No probe available. Exit without a reply so the parent uses the shell PID.
        process.exit(1)
    }
}

/**
 * Short-lived Electron `utilityProcess` helper that runs node-pty's Windows
 * `conpty_console_list` native probe in isolation from the PTY host so
 * `FreeConsole()` / `AttachConsole(pid)` never touches a shared `ptyHost`
 * process and `runAsNode: false` never launches a second Tabby instance.
 */
const agentPath = process.argv[2]
const shellPid = Number.parseInt(process.argv[3] ?? '', 10)
let consoleProcessList: number[] = []

if (agentPath && shellPid > 0) {
    const getConsoleProcessList = loadProbe(agentPath)
    try {
        consoleProcessList = getConsoleProcessList(shellPid)
    } catch {
        // AttachConsole can fail if the process already exited or is invalid.
        consoleProcessList = []
    }
}

process.parentPort.postMessage(consoleProcessList)
process.exit(0)
