import { ipcMain, screen, WebContents } from 'electron'

interface NativeDrag {
    source: WebContents
    savedState: any
    cancel: () => void
    onNavigate: (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => void
    receiver?: WebContents
    resolve?: (accepted: boolean) => void
}

/**
 * Main-process tracking for native (HTML5/system DnD) drags.
 *
 * The drag itself is driven entirely by the operating system's native drag &
 * drop (the renderer sets the payload into the DataTransfer at dragstart and
 * the compositor renders the drag image). The main process only needs to
 * correlate a drop that landed in *another* window back to the source window,
 * plus carry the out-of-band state that must not ride in the DataTransfer
 * (cross-process custom-DnD blobs are size-limited and can be dropped by the
 * compositor, which would intermittently kill the drop):
 *
 *  - source renderer  `app:native-drag-start {dragId, savedState}` → remember
 *                      sender + the serialized state (session screen state,
 *                      or the workspace recovery token once it finished
 *                      serializing asynchronously)
 *  - source renderer  `app:native-drag-state-update {dragId, state}` → replace
 *                      the registered state (workspace tokens)
 *  - receiving window `app:native-drag-state {dragId}` → return the state
 *                      (sync); null once the source released the drag
 *  - receiving window successfully restored a single session
 *                    `app:native-drag-accepted {dragId}` → notify the source
 *  - source renderer `window:native-drag-committed {dragId}` → drop local copy
 *  - whole workspaces use `app:workspace-transfer-request` instead. The
 *    receiver waits for the source's `app:workspace-transfer-confirm` or
 *    cancellation before keeping its copy.
 *  - source renderer `app:native-drag-end {dragId}`     → forget (no drop)
 */
export function setupNativeDrag (): void {
    const sources = new Map<string, NativeDrag>()

    function watch (wc: WebContents, entry: NativeDrag): void {
        wc.once('destroyed', entry.cancel)
        wc.once('render-process-gone', entry.cancel)
        wc.on('did-start-navigation', entry.onNavigate)
    }

    function unwatch (wc: WebContents, entry: NativeDrag): void {
        wc.off('destroyed', entry.cancel)
        wc.off('render-process-gone', entry.cancel)
        wc.off('did-start-navigation', entry.onNavigate)
    }

    function finish (id: string, accepted = false): void {
        const entry = sources.get(id)
        if (!entry) { return }
        sources.delete(id)
        unwatch(entry.source, entry)
        if (entry.receiver) {
            unwatch(entry.receiver, entry)
        }
        entry.resolve?.(accepted)
    }

    ipcMain.on('app:native-drag-start', (event, dragId, savedState) => {
        const id = String(dragId)
        if (sources.has(id)) { return }
        const cancel = () => finish(id)
        const onNavigate = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
            if (!isInPlace && isMainFrame) {
                finish(id)
            }
        }
        const entry: NativeDrag = { source: event.sender, savedState, cancel, onNavigate }
        sources.set(id, entry)
        watch(event.sender, entry)
    })

    ipcMain.on('app:native-drag-state-update', (event, dragId, state) => {
        const entry = sources.get(String(dragId))
        if (entry?.source === event.sender) {
            entry.savedState = state
        }
    })

    ipcMain.on('app:native-drag-end', (event, dragId) => {
        if (sources.get(String(dragId))?.source === event.sender) {
            finish(String(dragId))
        }
    })

    ipcMain.on('app:native-drag-state', (event, dragId) => {
        event.returnValue = sources.get(String(dragId))?.savedState ?? null
    })

    ipcMain.on('app:native-drag-accepted', (_event, dragId) => {
        const entry = sources.get(String(dragId))
        if (!entry || entry.receiver !== undefined || entry.savedState?.type === 'app:split-tab') {
            return
        }
        finish(String(dragId))
        entry.source.send('window:native-drag-committed', String(dragId))
    })

    // A workspace is provisional until the source checks that its sessions
    // still match the snapshot. Cancellation and confirmation consume the same
    // entry, so a slow restore cannot commit after the source timed out.
    ipcMain.handle('app:workspace-transfer-request', (event, id: string) => {
        const dragId = String(id)
        const entry = sources.get(dragId)
        if (!entry || entry.receiver !== undefined || entry.source === event.sender || entry.savedState?.type !== 'app:split-tab') {
            return false
        }
        return new Promise<boolean>(resolve => {
            entry.resolve = resolve
            entry.receiver = event.sender
            watch(event.sender, entry)
            entry.source.send('window:workspace-transfer-request', dragId)
        })
    })

    ipcMain.on('app:workspace-transfer-confirm', (event, id: string) => {
        const dragId = String(id)
        const entry = sources.get(dragId)
        const ready = entry?.source === event.sender && !!entry.receiver && !entry.receiver.isDestroyed()
        if (ready) { finish(dragId, true) }
        event.returnValue = ready
    })

    // Placement query for a detached workspace's new window (drag released
    // outside every window): the renderer cannot know the OS cursor position.
    ipcMain.on('app:get-cursor-screen-point', event => {
        event.returnValue = screen.getCursorScreenPoint()
    })
}
