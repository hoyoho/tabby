import { ipcMain, screen, WebContents } from 'electron'

const NATIVE_DRAG_TTL_MS = 5 * 60 * 1000
const WORKSPACE_TRANSFER_TIMEOUT_MS = 15_000

interface NativeDrag {
    source: WebContents
    savedState: any
    cancel: () => void
    onNavigate: (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => void
    ttlTimer?: ReturnType<typeof setTimeout>
    transferTimer?: ReturnType<typeof setTimeout>
    receiver?: WebContents
    sourceEnded?: boolean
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
 *  - receiving window `app:native-drag-claim {dragId}` → atomically reserve a
 *                      single-session drag before calling attachForTransfer()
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
        if (entry.ttlTimer) {
            clearTimeout(entry.ttlTimer)
            entry.ttlTimer = undefined
        }
        if (entry.transferTimer) {
            clearTimeout(entry.transferTimer)
            entry.transferTimer = undefined
        }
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
        const ttlTimer = setTimeout(cancel, NATIVE_DRAG_TTL_MS)
        ttlTimer.unref()
        const entry: NativeDrag = { source: event.sender, savedState, cancel, onNavigate, ttlTimer }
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
        const id = String(dragId)
        const entry = sources.get(id)
        if (entry?.source !== event.sender) {
            return
        }
        // If a receiver window has already claimed this single-session drag
        // and is still alive, remember that the source ended and let the
        // receiver's commit/release or transfer timeout settle it.
        if (entry.receiver && !entry.receiver.isDestroyed() && entry.savedState?.type !== 'app:split-tab') {
            entry.sourceEnded = true
            return
        }
        finish(id)
    })

    ipcMain.on('app:native-drag-state', (event, dragId) => {
        event.returnValue = sources.get(String(dragId))?.savedState ?? null
    })

    ipcMain.on('app:native-drag-claim', (event, dragId) => {
        const id = String(dragId)
        const entry = sources.get(id)
        if (
            !entry
            || entry.receiver !== undefined
            || entry.source === event.sender
            || entry.source.isDestroyed()
            || entry.savedState?.type === 'app:split-tab'
        ) {
            event.returnValue = false
            return
        }
        entry.receiver = event.sender
        watch(event.sender, entry)
        if (entry.transferTimer) {
            clearTimeout(entry.transferTimer)
        }
        entry.transferTimer = setTimeout(() => finish(id, false), WORKSPACE_TRANSFER_TIMEOUT_MS)
        entry.transferTimer.unref()
        event.returnValue = true
    })

    ipcMain.on('app:native-drag-release', (event, dragId) => {
        const id = String(dragId)
        const entry = sources.get(id)
        if (entry?.receiver === event.sender && !entry.resolve) {
            unwatch(event.sender, entry)
            entry.receiver = undefined
            if (entry.transferTimer) {
                clearTimeout(entry.transferTimer)
                entry.transferTimer = undefined
            }
            if (entry.sourceEnded) {
                finish(id, false)
            }
        }
    })

    ipcMain.on('app:native-drag-accepted', (event, dragId) => {
        const id = String(dragId)
        const entry = sources.get(id)
        if (
            !entry
            || entry.source === event.sender
            || entry.receiver !== undefined && entry.receiver !== event.sender
            || entry.savedState?.type === 'app:split-tab'
        ) {
            event.returnValue = false
            return
        }
        finish(id)
        if (entry.source.isDestroyed()) {
            event.returnValue = false
            return
        }
        try {
            entry.source.send('window:native-drag-committed', id)
            event.returnValue = true
        } catch {
            event.returnValue = false
        }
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
        if (entry.source.isDestroyed()) {
            finish(dragId)
            return false
        }
        return new Promise<boolean>(resolve => {
            entry.resolve = resolve
            entry.receiver = event.sender
            watch(event.sender, entry)
            // Mirror the renderer's transfer timeout in main so a late confirm
            // can never commit after the receiver already discarded its copy.
            entry.transferTimer = setTimeout(() => finish(dragId, false), WORKSPACE_TRANSFER_TIMEOUT_MS)
            entry.transferTimer.unref()
            try {
                entry.source.send('window:workspace-transfer-request', dragId)
            } catch {
                finish(dragId)
            }
        })
    })

    ipcMain.on('app:workspace-transfer-cancel', (event, id: string) => {
        const dragId = String(id)
        const entry = sources.get(dragId)
        if (entry && (entry.receiver === event.sender || entry.source === event.sender)) {
            finish(dragId, false)
        }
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
