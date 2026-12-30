import { PTYHostCommand, PTYHostEvent } from './ptyProtocol'
import { installConsoleListForkIntercept } from './consoleListBridge'
import { PTYHostRuntime } from './ptyHostRuntime'

/**
 * Runs node-pty inside an Electron `utilityProcess` (used on Windows so a
 * native ConPTY teardown crash cannot take the whole app down). The main
 * process talks to it over `process.parentPort`; see `ptyProtocol.ts` for the
 * message shapes and `pty.ts` for the main-side proxy.
 */

const port = process.parentPort

function send (message: PTYHostEvent): void {
    port.postMessage(message)
}

const pendingConsoleLists = new Map<number, (pids: number[]) => void>()
let nextConsoleListReqId = 1

if (process.platform === 'win32') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    installConsoleListForkIntercept(require('child_process'), (agentPath, pid, onResult) => {
        const reqId = nextConsoleListReqId++
        pendingConsoleLists.set(reqId, onResult)
        send({ t: 'console-process-list', reqId, agentPath, pid })
    })
}

const runtime = new PTYHostRuntime(send)

port.on('message', (event: { data: PTYHostCommand }) => {
    const command = event.data
    if (command.t === 'console-process-list-result') {
        const callback = pendingConsoleLists.get(command.reqId)
        if (callback) {
            pendingConsoleLists.delete(command.reqId)
            callback(command.pids)
        }
        return
    }
    runtime.handleCommand(command)
})
