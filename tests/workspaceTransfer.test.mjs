import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { Subject } from 'rxjs'
import { loadModule } from './loadModule.mjs'

const decorator = () => () => {}
const angular = { Component: decorator, Input: decorator, ViewChild: decorator, HostListener: decorator, Injectable: decorator, Inject: decorator, Optional: decorator }
const { SSHTabComponent } = loadModule('../tabby-ssh/src/components/sshTab.component.ts', {
    '@angular/core': angular,
    '@biesbjerg/ngx-translate-extract-marker': {},
    'tabby-core': { SubscriptionContainer: class { subscribe () {} cancelAll () {} } },
    'tabby-terminal': {
        BaseTerminalTabComponent: { styles: [] },
        ConnectableTerminalTabComponent: class {
            hotkeys = {}
            sessionChanged$ = new Subject()
            subscribeUntilDestroyed () {}
            ngOnInit () {}
            async initializeSession () {}
            async getRecoveryToken () { return {} }
        },
    },
    '../session/ssh': {},
    '../session/shell': {},
    './sshPortForwardingModal.component': {},
    './sshTab.component.pug': '',
    './sshTab.component.scss': '',
})

const transfer = { includeState: true, includeTerminalModes: true }

test('a second drag before first focus forwards both SSH ids and the original screen', async () => {
    const tab = Object.assign(new SSHTabComponent(), {
        restoreConnectionId: 'connection', restoreChannelId: 'shell',
        savedState: 'screen', terminalModes: { altScreen: true }, pendingOutput: 'more',
    })
    const token = await tab.getRecoveryToken(transfer)
    assert.equal(token.sshConnectionId, 'connection')
    assert.equal(token.shellChannelId, 'shell')
    assert.equal(token.savedState, 'screen')
    assert.deepEqual(token.terminalModes, tab.terminalModes)
    assert.equal(token.pendingOutput, 'more')
    assert.equal((await tab.getRecoveryToken()).shellChannelId, null)
    assert.equal((await tab.getRecoveryToken({ includeState: true })).pendingOutput, undefined)
})

test('a live SSH shell attaches before focus and is only resized on first focus', async t => {
    const ssh = { attach: t.mock.fn(() => true) }
    const shell = { open: true, attachTransferredChannel: t.mock.fn(), resize: t.mock.fn() }
    const tab = Object.assign(new SSHTabComponent(), {
        restoreConnectionId: 'c', restoreChannelId: 's', pendingOutput: 'pending',
        sshCallbackBridge: { findSession: () => ssh }, size: { columns: 80, rows: 24 },
        createShellSession () {
            this.session = shell
            return shell
        },
        initializeSessionMaybeMultiplex: t.mock.fn(),
    })
    assert.equal(tab.attachForTransfer(), true)
    assert.deepEqual(ssh.attach.mock.calls[0].arguments, ['c', 's'])
    assert.deepEqual(shell.attachTransferredChannel.mock.calls[0].arguments, ['s', 'pending'])
    await tab.initializeSession()
    assert.equal(tab.initializeSessionMaybeMultiplex.mock.callCount(), 0)
    assert.deepEqual(shell.resize.mock.calls[0].arguments, [80, 24])
})

test('a missing channel rejects a live move without logging in or opening a replacement shell', t => {
    const tab = Object.assign(new SSHTabComponent(), {
        restoreConnectionId: 'c', restoreChannelId: 'gone',
        sshCallbackBridge: { findSession: () => ({ attach: () => false }) },
        createShellSession: t.mock.fn(), initializeSessionMaybeMultiplex: t.mock.fn(),
    })
    assert.equal(tab.attachForTransfer(), false)
    assert.equal(tab.createShellSession.mock.callCount(), 0)
    assert.equal(tab.initializeSessionMaybeMultiplex.mock.callCount(), 0)
})

const { AppService } = loadModule('../tabby-core/src/services/app.service.ts', {
    '@angular/core': angular,
    '../api/session': {},
    '../api/mainProcess': {},
    '../components/workspace.component': {},
    '../components/renameTabModal.component': {},
    '../components/workspace.dragDrop': {
        generateDragId: () => 'move',
        isWorkspaceDraggedOver: () => true,
        resetWorkspaceDraggedOver: () => {},
        removeDragImageClones: () => document.ghostsRemoved++,
    },
})

// Use the real source and main-process registry, with in-memory WebContents.
function moveFixture (t) {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ipcMain = new EventEmitter()
    const handlers = new Map()
    ipcMain.handle = (name, handler) => handlers.set(name, handler)
    const { setupNativeDrag } = loadModule('../app/lib/nativeDrag.ts', { electron: { ipcMain } })
    setupNativeDrag()

    const source = new EventEmitter()
    source.isDestroyed = () => false
    const receiver = new EventEmitter()
    receiver.isDestroyed = () => false
    const send = (name, ...args) => {
        const event = { sender: source }
        ipcMain.emit(name, event, ...args)
        return event.returnValue
    }
    const sessions = [{ transferIdentity: {} }, { transferIdentity: {} }]
    const tab = {
        destroyed$: new Subject(), getAllTabs: () => sessions,
        keepAllSessionsAlive: t.mock.fn(), destroy: t.mock.fn(),
    }
    const hostApp = {
        workspaceTransferRequested$: new Subject(),
        nativeDragStart: (...args) => send('app:native-drag-start', ...args),
        nativeDragStateUpdate: (...args) => send('app:native-drag-state-update', ...args),
        nativeDragEnd: id => send('app:native-drag-end', id),
        confirmWorkspaceTransfer: id => send('app:workspace-transfer-confirm', id),
        newWindow: t.mock.fn(),
    }
    source.send = (name, id) => {
        assert.equal(name, 'window:workspace-transfer-request')
        hostApp.workspaceTransferRequested$.next(id)
    }
    const app = Object.assign(Object.create(AppService.prototype), {
        tabs: [tab], hostApp, selfDragIds: [], maybeCloseWindowWhenEmpty () {},
        tabRecovery: { getFullRecoveryToken: async () => ({ type: 'app:split-tab' }) },
    })
    const request = async id => handlers.get('app:workspace-transfer-request')({ sender: receiver }, id)
    const readSnapshot = id => send('app:native-drag-state', id)
    return { app, tab, sessions, request, readSnapshot, receiver, source }
}

test('only the matching receiver can claim a workspace, exactly once', async t => {
    const { app, tab, request, source, receiver } = moveFixture(t)
    await app.moveWorkspaceToWindow(tab)
    assert.equal(app.hostApp.newWindow.mock.calls[0].arguments[0].recoveryToken.dragId, 'move')
    assert.equal(await request('other'), false)
    assert.equal(tab.destroy.mock.callCount(), 0)
    assert.equal(await request('move'), true)
    assert.equal(await request('move'), false)
    assert.deepEqual(tab.keepAllSessionsAlive.mock.calls[0].arguments, [true])
    assert.equal(tab.destroy.mock.callCount(), 1)
    assert.equal(source.listenerCount('destroyed'), 0)
    assert.equal(receiver.listenerCount('destroyed'), 0)
})

test('adding a session after serialization keeps the entire original workspace', async t => {
    const { app, tab, request, sessions } = moveFixture(t)
    await app.moveWorkspaceToWindow(tab)
    sessions.push({ transferIdentity: {} })
    assert.equal(await request('move'), false)
    assert.equal(tab.destroy.mock.callCount(), 0)
    assert.equal(tab.keepAllSessionsAlive.mock.callCount(), 0)
})

test('reconnecting in place invalidates the snapshot even if the tab count is unchanged', async t => {
    const { app, tab, request, sessions } = moveFixture(t)
    await app.moveWorkspaceToWindow(tab)
    sessions[0].transferIdentity = {}
    assert.equal(await request('move'), false)
    assert.equal(tab.destroy.mock.callCount(), 0)
})

test('a receiver holding a snapshot discards its copy when the source times out', async t => {
    const { app, tab, request, readSnapshot } = moveFixture(t)
    await app.moveWorkspaceToWindow(tab)
    const copy = { initialized$: new Subject(), keepAllSessionsAlive: t.mock.fn(), destroy: t.mock.fn() }
    const receivingApp = Object.assign(Object.create(AppService.prototype), {
        tabs: [], addTabRaw (workspace) { this.tabs.push(workspace) },
        hostApp: { nativeDragState: readSnapshot, requestWorkspaceTransfer: request, cancelWorkspaceTransfer: t.mock.fn() },
        tabRecovery: { recoverTab: async () => ({}) },
        tabsService: { create: () => copy },
    })
    const restoring = receivingApp.receiveWorkspace('move', null)
    // The receiver has the token but has not yet attached its child sessions.
    t.mock.timers.tick(15001)
    await Promise.resolve()
    copy.initialized$.next()
    await restoring
    assert.equal(readSnapshot('move'), null)
    assert.equal(tab.destroy.mock.callCount(), 0)
    assert.equal(copy.destroy.mock.callCount(), 1)
    assert.deepEqual(copy.keepAllSessionsAlive.mock.calls[0].arguments, [true])
})

test('a receiver closing between request and confirmation leaves the source intact', async t => {
    const { app, tab, request, receiver, source } = moveFixture(t)
    await app.moveWorkspaceToWindow(tab)
    const deliver = source.send
    source.send = (...args) => {
        receiver.emit('destroyed')
        deliver(...args)
    }
    assert.equal(await request('move'), false)
    assert.equal(tab.destroy.mock.callCount(), 0)
})

function nativeDragFixture (t) {
    const fixture = moveFixture(t)
    const events = new EventEmitter()
    const classes = new Set()
    globalThis.window = {
        addEventListener: (name, callback) => events.on(name, callback),
        removeEventListener: (name, callback) => events.off(name, callback),
    }
    globalThis.document = {
        ghostsRemoved: 0,
        body: { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } },
    }
    t.after(() => {
        delete globalThis.window
        delete globalThis.document
    })
    fixture.app.hideWsInsertionMarker = t.mock.fn()
    return { ...fixture, events, classes }
}

test('normal input cancels an interrupted workspace drag without destroying its sessions', async t => {
    const { app, tab, events, classes, readSnapshot } = nativeDragFixture(t)
    await app.beginWorkspaceNativeDrag(tab, 'interrupted')
    assert.equal(classes.has('ws-workspace-drag'), true)
    events.emit('keydown', { type: 'keydown', key: 'A' })
    assert.ok(readSnapshot('interrupted'))
    events.emit('mousedown', { type: 'mousedown' })
    assert.equal(classes.has('ws-workspace-drag'), false)
    assert.equal(readSnapshot('interrupted'), null)
    assert.equal(document.ghostsRemoved, 1)
    assert.equal(tab.destroy.mock.callCount(), 0)
    assert.equal(events.listenerCount('mousedown'), 0)
    assert.equal(events.listenerCount('keydown'), 0)
})

test('normal input after dragend does not cancel a pending cross-window handoff', async t => {
    const { app, tab, events, classes, request } = nativeDragFixture(t)
    await app.beginWorkspaceNativeDrag(tab, 'drop')
    app.endWorkspaceNativeDrag(tab, 'move')
    assert.equal(classes.has('ws-workspace-drag'), false)
    assert.equal(document.ghostsRemoved, 1)
    events.emit('mousedown', { type: 'mousedown' })
    assert.equal(await request('drop'), true)
    assert.equal(tab.destroy.mock.callCount(), 1)
    assert.equal(document.ghostsRemoved, 1)
})

test('a second drag started while a workspace is restoring waits for initialized sessions', async t => {
    const { app, tab, request } = moveFixture(t)
    const initialized$ = new Subject()
    let restoring = true
    tab.initialized$ = initialized$
    Object.defineProperty(tab, 'isRestoring', { get: () => restoring })
    const liveSessions = [{ transferIdentity: {} }, { transferIdentity: {} }]
    let currentSessions = []
    tab.getAllTabs = () => currentSessions

    const moving = app.moveWorkspaceToWindow(tab)
    currentSessions = liveSessions
    restoring = false
    initialized$.next()
    initialized$.complete()
    await moving

    assert.equal(await request('move'), true)
    assert.equal(tab.destroy.mock.callCount(), 1)
})

test('mutating after restoration finishes still rejects a restoring-time drag', async t => {
    const { app, tab, sessions, request } = moveFixture(t)
    const initialized$ = new Subject()
    let restoring = true
    let current = []
    tab.initialized$ = initialized$
    Object.defineProperty(tab, 'isRestoring', { get: () => restoring })
    tab.getAllTabs = () => current

    const moving = app.moveWorkspaceToWindow(tab)
    current = [...sessions]
    restoring = false
    initialized$.next()
    initialized$.complete()
    await moving
    current.push({ transferIdentity: {} })

    assert.equal(await request('move'), false)
    assert.equal(tab.destroy.mock.callCount(), 0)
})

test('a transferred SSH tab that closes before first focus does not auto-reconnect', async t => {
    const ssh = { attach: () => true }
    const shell = { open: true, attachTransferredChannel: t.mock.fn(), resize: t.mock.fn() }
    const tab = Object.assign(new SSHTabComponent(), {
        restoreConnectionId: 'c', restoreChannelId: 's', pendingOutput: 'pending',
        sshCallbackBridge: { findSession: () => ssh }, size: { columns: 80, rows: 24 },
        reconnectOffered: false,
        createShellSession () {
            this.session = shell
            return shell
        },
        initializeSessionMaybeMultiplex: t.mock.fn(),
    })
    assert.equal(tab.attachForTransfer(), true)
    // Simulate remote disconnect before the user focuses the background tab.
    shell.open = false
    tab.session = null
    tab.reconnectOffered = true
    await tab.initializeSession()
    assert.equal(tab.initializeSessionMaybeMultiplex.mock.callCount(), 0)
    assert.equal(tab.reconnectOffered, true)
})

test('receiveWorkspace returns false on request timeout and destroys the provisional copy', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const copy = { initialized$: new Subject(), keepAllSessionsAlive: t.mock.fn(), destroy: t.mock.fn() }
    let requestStarted
    const started = new Promise(resolve => { requestStarted = resolve })
    const receivingApp = Object.assign(Object.create(AppService.prototype), {
        tabs: [], addTabRaw (workspace) { this.tabs.push(workspace) },
        hostApp: {
            nativeDragState: () => ({ type: 'app:split-tab' }),
            requestWorkspaceTransfer: () => {
                requestStarted()
                return new Promise(() => {})
            },
            cancelWorkspaceTransfer: t.mock.fn(),
        },
        tabRecovery: { recoverTab: async () => ({}) },
        tabsService: { create: () => copy },
    })
    const receiving = receivingApp.receiveWorkspace('hang', null)
    await Promise.resolve()
    copy.initialized$.next()
    copy.initialized$.complete()
    await started
    t.mock.timers.tick(15001)
    assert.equal(await receiving, false)
    assert.equal(copy.destroy.mock.callCount(), 1)
    assert.deepEqual(copy.keepAllSessionsAlive.mock.calls[0].arguments, [true])
})

test('nativeDrag cancels transfers on render-process-gone and main-frame navigation with zero leaked listeners', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const trigger of ['render-process-gone', 'did-start-navigation']) {
        const ipcMain = new EventEmitter()
        const handlers = new Map()
        ipcMain.handle = (name, handler) => handlers.set(name, handler)
        const { setupNativeDrag } = loadModule('../app/lib/nativeDrag.ts', { electron: { ipcMain } })
        setupNativeDrag()
        const source = new EventEmitter()
        source.isDestroyed = () => false
        source.send = () => {}
        const receiver = new EventEmitter()
        receiver.isDestroyed = () => false
        ipcMain.emit('app:native-drag-start', { sender: source }, 'move', { type: 'app:split-tab' })
        const pending = handlers.get('app:workspace-transfer-request')({ sender: receiver }, 'move')
        if (trigger === 'did-start-navigation') {
            // In-place and subframe navigations must NOT cancel.
            receiver.emit('did-start-navigation', {}, 'https://example.com', true, true)
            receiver.emit('did-start-navigation', {}, 'https://example.com', false, false)
            assert.equal(source.listenerCount('did-start-navigation'), 1)
            receiver.emit('did-start-navigation', {}, 'https://example.com', false, true)
        } else {
            source.emit('render-process-gone')
        }
        assert.equal(await pending, false)
        for (const ev of ['destroyed', 'render-process-gone', 'did-start-navigation']) {
            assert.equal(source.listenerCount(ev), 0)
            assert.equal(receiver.listenerCount(ev), 0)
        }
    }
})

test('nativeDrag handles an already-destroyed source without throwing or hanging', async () => {
    const ipcMain = new EventEmitter()
    const handlers = new Map()
    ipcMain.handle = (name, handler) => handlers.set(name, handler)
    const { setupNativeDrag } = loadModule('../app/lib/nativeDrag.ts', { electron: { ipcMain } })
    setupNativeDrag()

    const deadSource = new EventEmitter()
    deadSource.isDestroyed = () => true
    deadSource.send = () => { throw new Error('webContents destroyed') }
    const liveReceiver = new EventEmitter()
    liveReceiver.isDestroyed = () => false

    ipcMain.emit('app:native-drag-start', { sender: deadSource }, 'single-dead', { type: 'app:local' })
    const acceptDeadEvent = { sender: liveReceiver, returnValue: null }
    ipcMain.emit('app:native-drag-accepted', acceptDeadEvent, 'single-dead')
    assert.equal(acceptDeadEvent.returnValue, false)
    assert.equal(deadSource.listenerCount('destroyed'), 0)

    // Late accept after source already timed out and called native-drag-end returns false.
    const lateAcceptEvent = { sender: liveReceiver, returnValue: null }
    ipcMain.emit('app:native-drag-accepted', lateAcceptEvent, 'single-dead')
    assert.equal(lateAcceptEvent.returnValue, false)

    ipcMain.emit('app:native-drag-start', { sender: deadSource }, 'ws-dead', { type: 'app:split-tab' })
    assert.equal(await handlers.get('app:workspace-transfer-request')({ sender: liveReceiver }, 'ws-dead'), false)
    assert.equal(deadSource.listenerCount('destroyed'), 0)
    assert.equal(liveReceiver.listenerCount('destroyed'), 0)

    // Even if isDestroyed() returns false, a synchronous throw from send() must
    // clean up the entry and resolve false instead of hanging.
    const throwingSource = new EventEmitter()
    throwingSource.isDestroyed = () => false
    throwingSource.send = () => { throw new Error('send failed') }
    ipcMain.emit('app:native-drag-start', { sender: throwingSource }, 'ws-throw', { type: 'app:split-tab' })
    assert.equal(await handlers.get('app:workspace-transfer-request')({ sender: liveReceiver }, 'ws-throw'), false)
    assert.equal(throwingSource.listenerCount('destroyed'), 0)
    assert.equal(liveReceiver.listenerCount('destroyed'), 0)
})

test('hidden local, serial, and telnet tabs preserve live ids and saved state on recovery', async () => {
    const baseTerminal = class {
        static template = ''
        static styles = []
        static animations = []
    }
    const { TerminalTabComponent } = loadModule('../tabby-local/src/components/terminalTab.component.ts', {
        '@angular/core': angular,
        'tabby-core': { Platform: { Windows: 'win32' }, WIN_BUILD_CONPTY_SUPPORTED: 1, isWindowsBuild: () => true },
        'tabby-terminal': { BaseTerminalTabComponent: baseTerminal },
        '../api': { UACService: 'uac' },
        '../session': {},
    })
    const localTab = Object.assign(new TerminalTabComponent(), {
        frontendIsReady: false,
        session: null,
        profile: { options: { cwd: '/tmp', restoreFromPTYID: 'pty-1' } },
        savedState: 'local-screen',
        terminalModes: { altScreen: true },
        hostApp: { platform: 'win32' },
    })
    const localToken = await localTab.getRecoveryToken(transfer)
    assert.equal(localToken.profile.options.restoreFromPTYID, 'pty-1')
    assert.equal(localToken.savedState, 'local-screen')
    assert.deepEqual(localToken.terminalModes, { altScreen: true })
    assert.equal((await localTab.getRecoveryToken({ includeState: false })).profile.options.restoreFromPTYID, undefined)

    const baseConnectable = class {
        hotkeys = {}
        subscribeUntilDestroyed () {}
        ngOnInit () {}
        async getRecoveryToken () { return {} }
    }
    const { SerialTabComponent } = loadModule('../tabby-serial/src/components/serialTab.component.ts', {
        '@angular/core': angular,
        'tabby-core': {},
        'tabby-terminal': { BaseTerminalTabComponent: baseTerminal, ConnectableTerminalTabComponent: baseConnectable },
        '../api': {},
        '../services/serial.service': {},
        './serialTab.component.pug': '',
    })
    const serialTab = Object.assign(new SerialTabComponent(), {
        frontendIsReady: false,
        session: null,
        restorePortId: 'port-1',
        savedState: 'serial-screen',
        terminalModes: { bracketedPaste: true },
    })
    const serialToken = await serialTab.getRecoveryToken(transfer)
    assert.equal(serialToken.portId, 'port-1')
    assert.equal(serialToken.savedState, 'serial-screen')
    assert.deepEqual(serialToken.terminalModes, { bracketedPaste: true })

    const { TelnetTabComponent } = loadModule('../tabby-telnet/src/components/telnetTab.component.ts', {
        '@angular/core': angular,
        '@biesbjerg/ngx-translate-extract-marker': {},
        'tabby-core': {},
        'tabby-terminal': { BaseTerminalTabComponent: baseTerminal, ConnectableTerminalTabComponent: baseConnectable },
        '../session': {},
    })
    const telnetTab = Object.assign(new TelnetTabComponent(), {
        frontendIsReady: false,
        session: null,
        restoreSocketId: 'sock-1',
        savedState: 'telnet-screen',
        terminalModes: { cursorKeys: true },
    })
    const telnetToken = await telnetTab.getRecoveryToken(transfer)
    assert.equal(telnetToken.socketId, 'sock-1')
    assert.equal(telnetToken.savedState, 'telnet-screen')
    assert.deepEqual(telnetToken.terminalModes, { cursorKeys: true })
})
