import { ipcMain } from 'electron'
import {
    GRACE_PERIOD_MS,
    HostedConnection,
    HostedConnectionHost,
    dropWindowClaims,
    destroyAllConnections,
} from './hostedConnectionCore'

export {
    GRACE_PERIOD_MS,
    HostedConnection,
    HostedConnectionHost,
    dropWindowClaims,
    destroyAllConnections,
}

/**
 * Registers the attach/detach/kill/write endpoints shared by every
 * hosted-connection protocol (spawn and protocol-specific endpoints stay
 * with each manager).
 */
export function registerHostedConnectionEndpoints (
    protocol: string,
    connections: Record<string, HostedConnection|undefined>,
): void {
    ipcMain.on(`${protocol}:attach`, (event, id) => {
        const conn = Object.prototype.hasOwnProperty.call(connections, id) ? connections[id] : undefined
        if (conn && !conn.closed) {
            const senderId = event.sender.id
            conn.addAttacher(senderId)
            conn.cancelGrace()
            event.returnValue = true
            // Defer queue drain by one tick so the renderer finishes wiring
            // its IPC listeners after sendSync returns (matches ssh:attach).
            setImmediate(() => {
                if (!conn.closed && conn.attachers.has(senderId)) {
                    conn.onAttach()
                }
            })
        } else {
            event.returnValue = false
        }
    })

    ipcMain.on(`${protocol}:detach`, (event, id) => {
        const conn = Object.prototype.hasOwnProperty.call(connections, id) ? connections[id] : undefined
        if (!conn) {
            return
        }
        if (conn.removeAttacher(event.sender.id) && !conn.attachers.size && !conn.closed) {
            conn.onDetach()
        }
        conn.armGrace()
    })

    ipcMain.on(`${protocol}:kill`, (event, id, signal?: string) => {
        const conn = Object.prototype.hasOwnProperty.call(connections, id) ? connections[id] : undefined
        if (!conn) {
            return
        }
        const senderId = event.sender.id
        // Allow signal escalation (e.g. SIGTERM -> SIGKILL on POSIX) while an
        // already-closing connection finishes tearing down.
        if (conn.closed) {
            if (!conn.attachers.size || conn.attachers.has(senderId)) {
                conn.kill(signal)
            }
            return
        }
        if (!conn.attachers.has(senderId)) {
            return
        }
        // If another window or another proxy in this window still holds a live
        // claim (e.g. cross-window transfer or same-window handoff), drop only
        // this proxy's claim without killing the connection underneath it.
        if (conn.hasOtherClaims(senderId)) {
            conn.removeAttacher(senderId)
            return
        }
        // Sole owner: keep it in `attachers` so it still receives the resulting
        // `exit`/`close` confirmation events (needed by POSIX graceful shutdown).
        conn.kill(signal)
    })

    ipcMain.on(`${protocol}:write`, (_event, id, data) => {
        const conn = Object.prototype.hasOwnProperty.call(connections, id) ? connections[id] : undefined
        if (!conn) {
            return
        }
        try {
            conn.write(Buffer.from(data))
        } catch { /* malformed payload */ }
    })
}
