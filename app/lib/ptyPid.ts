export interface PTYPidSocket {
    once?: (event: string, listener: () => void) => void
}

export interface PTYPidAgent {
    readonly innerPid?: number
}

export interface PTYPidSource {
    readonly pid?: number
    readonly _socket?: PTYPidSocket
    readonly _agent?: PTYPidAgent
}

export interface PTYPidReporter {
    tryReport: () => void
    finalize: () => void
}

/**
 * Reports a spawned PTY's OS pid as soon as it is known.
 *
 * On POSIX, `node-pty` populates `pty.pid` synchronously during `spawn()`.
 * On Windows ConPTY, `WindowsTerminal` creates the pipe asynchronously and leaves
 * `pid === 0` until `_socket` emits `'ready_datapipe'`. Calling `tryReport()`
 * on data events and `finalize()` on exit provides a fallback if the event
 * timing shifts or the child exits before a pid is assigned.
 */
export function observePTYPid (pty: PTYPidSource, onPid: (pid: number) => void): PTYPidReporter {
    let reported = false

    const currentPid = (): number => {
        if (typeof pty.pid === 'number' && pty.pid > 0) {
            return pty.pid
        }
        if (typeof pty._agent?.innerPid === 'number' && pty._agent.innerPid > 0) {
            return pty._agent.innerPid
        }
        return 0
    }

    const emitOnce = (pid: number): void => {
        if (reported) {
            return
        }
        reported = true
        onPid(pid)
    }

    const attemptReport = (): boolean => {
        if (reported) {
            return true
        }
        const pid = currentPid()
        if (pid > 0) {
            emitOnce(pid)
            return true
        }
        return false
    }

    const tryReport = (): void => {
        attemptReport()
    }

    const finalize = (): void => {
        emitOnce(currentPid())
    }

    if (!attemptReport() && typeof pty._socket?.once === 'function') {
        pty._socket.once('ready_datapipe', tryReport)
    }

    return { tryReport, finalize }
}
