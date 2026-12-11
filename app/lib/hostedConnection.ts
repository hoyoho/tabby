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
        const conn = connections[id]
        if (conn && !conn.closed) {
            conn.attachers.add(event.sender.id)
            conn.cancelGrace()
            event.returnValue = true
        } else {
            event.returnValue = false
        }
    })

    ipcMain.on(`${protocol}:detach`, (event, id) => {
        const conn = connections[id]
        if (!conn) {
            return
        }
        conn.attachers.delete(event.sender.id)
        conn.armGrace()
    })

    ipcMain.on(`${protocol}:kill`, (_event, id) => {
        connections[id]?.destroy()
    })

    ipcMain.on(`${protocol}:write`, (_event, id, data) => {
        connections[id]?.write(Buffer.from(data))
    })
}
