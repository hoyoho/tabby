import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { loadModule } from './loadModule.mjs'
import * as hostedConnectionCore from '../app/lib/hostedConnectionCore.ts'
import { DataQueue } from '../app/lib/dataQueue.ts'
const {
    HostedConnection,
    dropWindowClaims,
    destroyAllConnections,
} = hostedConnectionCore

class MockHost {
    sent = []

    sendToWebContents (webContentsIds, event, ...args) {
        this.sent.push({
            targets: [...webContentsIds].sort((a, b) => a - b),
            event,
            args,
        })
    }
}

class TestConnection extends HostedConnection {
    protocol = 'test'
    written = []
    destroyedCount = 0

    emitPublic (event, ...args) {
        this.emit(event, ...args)
    }

    doWrite (data) {
        this.written.push(data)
    }

    doDestroy () {
        this.destroyedCount++
    }
}

function wait (ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

test('HostedConnection registers initialAttacher before emitting and routes events only to attachers', () => {
    const host = new MockHost()
    const conn = new TestConnection('c1', host, 101, 50)

    assert.deepEqual([...conn.attachers], [101])
    conn.emitPublic('data', 'hello')
    conn.attachers.add(202)
    conn.emitPublic('data', 'world')
    conn.attachers.delete(101)
    conn.emitPublic('close')

    assert.deepEqual(host.sent, [
        { targets: [101], event: 'test:c1:data', args: ['hello'] },
        { targets: [101, 202], event: 'test:c1:data', args: ['world'] },
        { targets: [202], event: 'test:c1:close', args: [] },
    ])
})

test('HostedConnection destroys abandoned connection after grace period', async () => {
    const host = new MockHost()
    const conn = new TestConnection('c2', host, 1, 25)

    conn.attachers.delete(1)
    conn.armGrace()
    assert.equal(conn.closed, false)

    await wait(60)
    assert.equal(conn.closed, true)
    assert.equal(conn.destroyedCount, 1)
})

test('HostedConnection cancels grace timer when a target window re-attaches in time', async () => {
    const host = new MockHost()
    const conn = new TestConnection('c3', host, 1, 30)

    conn.attachers.delete(1)
    conn.armGrace()
    await wait(10)

    conn.attachers.add(2)
    conn.cancelGrace()
    await wait(50)

    assert.equal(conn.closed, false)
    assert.equal(conn.destroyedCount, 0)
    assert.deepEqual([...conn.attachers], [2])
})

test('dropWindowClaims drops only the closed window and arms grace only when last attacher leaves', () => {
    const host = new MockHost()
    const shared = new TestConnection('shared', host, 1, 5000)
    shared.attachers.add(2)
    const single = new TestConnection('single', host, 1, 5000)

    const connections = { shared, single }
    dropWindowClaims(connections, 1)

    assert.deepEqual([...shared.attachers], [2])
    assert.deepEqual([...single.attachers], [])

    // Clean up pending grace timer on single so the test finishes immediately
    single.cancelGrace()
})

test('destroyAllConnections destroys every connection idempotently', () => {
    const host = new MockHost()
    const a = new TestConnection('a', host, 1, 50)
    const b = new TestConnection('b', host, 2, 50)
    const connections = { a, b }

    destroyAllConnections(connections)
    destroyAllConnections(connections)

    assert.equal(a.closed, true)
    assert.equal(b.closed, true)
    assert.equal(a.destroyedCount, 1)
    assert.equal(b.destroyedCount, 1)
})

test('TelnetManager wires TCP socket pause/resume to DataQueue backpressure', async () => {
    const ipcMain = new EventEmitter()
    let paused = 0
    let resumed = 0
    const socket = Object.assign(new EventEmitter(), {
        pause () { paused++ },
        resume () { resumed++ },
        write () {},
        destroy () { this.emit('close') },
    })

    const hostedConnection = loadModule('../app/lib/hostedConnection.ts', {
        electron: { ipcMain },
        './hostedConnectionCore': hostedConnectionCore,
    })
    const { TelnetManager } = loadModule('../app/lib/telnet.ts', {
        electron: { ipcMain },
        net: { connect: () => socket },
        uuid: { v4: () => 't-1' },
        './hostedConnection': hostedConnection,
        './dataQueue': { DataQueue },
    })
    const host = new MockHost()
    new TelnetManager().init(host)

    const spawnEvent = { sender: { id: 1 }, returnValue: null }
    ipcMain.emit('telnet:spawn', spawnEvent, '127.0.0.1', 23)
    assert.equal(spawnEvent.returnValue, 't-1')

    // Exceed DataQueue's default 500KB in-flight window with a remaining backlog
    // so the next tick observes the full window and pauses the TCP socket.
    socket.emit('data', Buffer.alloc(700 * 1024, 0x41))
    await wait(20)
    assert.equal(paused, 1)
    assert.equal(resumed, 0)

    const emittedBytes = host.sent
        .filter(x => x.event === 'telnet:t-1:data')
        .reduce((sum, x) => sum + x.args[0].length, 0)
    ipcMain.emit('telnet:ack', { sender: { id: 1 } }, 't-1', emittedBytes)
    await wait(20)
    assert.equal(resumed, 1)

    ipcMain.emit('telnet:kill', { sender: { id: 1 } }, 't-1')
})

test('PTYManager marks exited PTY closed immediately and reaps per-session host after mode switch', async () => {
    const ipcMain = new EventEmitter()
    ipcMain.handle = () => {}
    const spawnedHosts = []
    const utilityProcess = {
        fork () {
            const proc = Object.assign(new EventEmitter(), {
                killed: 0,
                postMessage () {},
                kill () { this.killed++; this.emit('exit') },
            })
            spawnedHosts.push(proc)
            return proc
        },
    }

    const hostedConnection = loadModule('../app/lib/hostedConnection.ts', {
        electron: { ipcMain },
        './hostedConnectionCore': hostedConnectionCore,
    })
    const { PTYManager } = loadModule('../app/lib/pty.ts', {
        electron: { ipcMain, utilityProcess },
        uuid: { v4: () => 'p-1' },
        './hostedConnection': hostedConnection,
        './consoleListBridge': { runConsoleListProbe: async () => [] },
    })
    const app = Object.assign(new MockHost(), {
        configStore: { terminal: { ptyHostMode: 'per-session' } },
    })
    const manager = new PTYManager()
    manager.init(app)

    const spawnEvent = { sender: { id: 7 }, returnValue: null }
    ipcMain.emit('pty:spawn', spawnEvent, 'cmd.exe', [], {})
    assert.equal(spawnEvent.returnValue, 'p-1')
    assert.equal(spawnedHosts.length, 1)

    // Switch mode at runtime while the per-session host is active.
    app.configStore.terminal.ptyHostMode = 'shared'

    // Emit exit: attach must reject immediately (same tick) and the old
    // per-session host must be reaped once cleanup runs (immediately on
    // Windows, on 'close' on POSIX).
    spawnedHosts[0].emit('message', { t: 'event', id: 'p-1', event: 'exit', args: [0] })
    const attachEvent = { sender: { id: 8 }, returnValue: null }
    ipcMain.emit('pty:attach', attachEvent, 'p-1')
    assert.equal(attachEvent.returnValue, false)

    if (process.platform !== 'win32') {
        // POSIX keeps the connection registered until 'close' so trailing data
        // and pauseAfterExit still reach the renderer.
        await wait(10)
        assert.equal(spawnedHosts[0].killed, 0)
        spawnedHosts[0].emit('message', { t: 'event', id: 'p-1', event: 'close', args: [] })
    }

    await wait(10)
    assert.equal(spawnedHosts[0].killed, 1)
})

test('IPCConnectionProxy wraps Uint8Array from Electron IPC as Buffer and acks byteLength', () => {
    const ipcRenderer = new EventEmitter()
    const sent = []
    ipcRenderer.send = (channel, ...args) => sent.push({ channel, args })
    ipcRenderer.sendSync = () => true
    ipcRenderer.off = ipcRenderer.removeListener.bind(ipcRenderer)

    const { IPCConnectionProxy } = loadModule('../tabby-core/src/api/ipcConnectionProxy.ts', {
        electron: { ipcRenderer },
    })
    class TestProxy extends IPCConnectionProxy {
        protocol = 'serial'
        afterEvent (event, args) {
            if (event === 'data' && args[0] instanceof Uint8Array) {
                ipcRenderer.send('serial:ack', this.id, args[0].byteLength)
            }
        }
    }

    const proxy = new TestProxy()
    const received = []
    proxy.on('data', data => received.push(data))
    assert.equal(proxy.tryRestoreSync('s-1'), true)

    // Simulate Electron structured clone delivering a plain Uint8Array (not a Buffer).
    const payload = new Uint8Array([0xff, 0xfa, 0x18, 0x01, 0xff, 0xf0])
    assert.equal(Buffer.isBuffer(payload), false)
    ipcRenderer.emit('serial:s-1:data', {}, payload)

    assert.equal(received.length, 1)
    assert.equal(Buffer.isBuffer(received[0]), true)
    assert.equal(received[0].indexOf(Buffer.from([0xff, 0xf0]), 3), 4)
    assert.deepEqual(sent, [{ channel: 'serial:ack', args: ['s-1', 6] }])
})

test('SFTPSessionRegistry closes opened handle if sftp context closed while open() was pending', async () => {
    let resolveOpen
    let shutdownCalls = 0
    const fakeSftp = {
        closed$: { subscribe () {} },
        open () {
            return new Promise(resolve => { resolveOpen = resolve })
        },
        close () { return Promise.resolve() },
    }
    const fakeClient = {
        openSessionChannel: async () => ({}),
        activateSFTP: async () => fakeSftp,
    }

    const { SFTPSessionRegistry } = loadModule('../app/lib/sshSftp.ts', {
        uuid: { v4: () => 'id-1' },
        russh: { SFTPFileType: {} },
    })
    const registry = new SFTPSessionRegistry(() => {})
    const sftpId = await registry.open(fakeClient)

    const openPromise = registry.op(sftpId, 'open', ['/tmp/file', 'r'])
    registry.close(sftpId)
    resolveOpen({
        shutdown: async () => { shutdownCalls++ },
    })

    await assert.rejects(openPromise, /SFTP session is closed/)
    assert.equal(shutdownCalls, 1)
})

test('PTYHost watchdog terminates a hung host instead of resetting timeout on every ping', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    const ipcMain = new EventEmitter()
    ipcMain.handle = () => {}
    const spawnedHosts = []
    const utilityProcess = {
        fork () {
            const proc = Object.assign(new EventEmitter(), {
                killed: 0,
                sent: [],
                postMessage (msg) { this.sent.push(msg) },
                kill () { this.killed++; this.emit('exit') },
            })
            spawnedHosts.push(proc)
            return proc
        },
    }

    const hostedConnection = loadModule('../app/lib/hostedConnection.ts', {
        electron: { ipcMain },
        './hostedConnectionCore': hostedConnectionCore,
    })
    const { PTYManager } = loadModule('../app/lib/pty.ts', {
        electron: { ipcMain, utilityProcess },
        uuid: { v4: () => 'p-watchdog' },
        './hostedConnection': hostedConnection,
        './consoleListBridge': { runConsoleListProbe: async () => [] },
    })
    const app = Object.assign(new MockHost(), {
        configStore: { terminal: { ptyHostMode: 'per-session' } },
    })
    new PTYManager().init(app)

    const spawnEvent = { sender: { id: 1 }, returnValue: null }
    ipcMain.emit('pty:spawn', spawnEvent, 'cmd.exe', [], {})
    const proc = spawnedHosts[0]
    proc.emit('spawn')

    // Re-attaching resets in-flight flow control in ptyHost on the next tick.
    const attachEvent = { sender: { id: 2 }, returnValue: null }
    ipcMain.emit('pty:attach', attachEvent, 'p-watchdog')
    assert.equal(attachEvent.returnValue, true)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(proc.sent.some(m => m.t === 'reset-in-flight' && m.id === 'p-watchdog'))

    // Healthy pongs keep the host alive past 6s.
    t.mock.timers.tick(2000)
    proc.emit('message', { t: 'pong' })
    t.mock.timers.tick(2000)
    proc.emit('message', { t: 'pong' })
    t.mock.timers.tick(2000)
    proc.emit('message', { t: 'pong' })
    assert.equal(proc.killed, 0)

    // Once pongs stop, subsequent 2s pings must NOT keep resetting the 5s watchdog.
    t.mock.timers.tick(2000) // sends ping, arms 5s timeout
    t.mock.timers.tick(2000) // sends ping, must NOT reset timeout
    t.mock.timers.tick(2000) // sends ping, must NOT reset timeout (4s elapsed)
    assert.equal(proc.killed, 0)
    t.mock.timers.tick(1000) // 5s elapsed -> hung host killed
    assert.equal(proc.killed, 1)
})

test('TelnetManager resets inFlight on attach and stops DataQueue on remote close', async () => {
    const ipcMain = new EventEmitter()
    let paused = 0
    let resumed = 0
    const socket = Object.assign(new EventEmitter(), {
        pause () { paused++ },
        resume () { resumed++ },
        write () {},
        destroy () {},
    })

    const hostedConnection = loadModule('../app/lib/hostedConnection.ts', {
        electron: { ipcMain },
        './hostedConnectionCore': hostedConnectionCore,
    })
    const { TelnetManager } = loadModule('../app/lib/telnet.ts', {
        electron: { ipcMain },
        net: { connect: () => socket },
        uuid: { v4: () => 't-2' },
        './hostedConnection': hostedConnection,
        './dataQueue': { DataQueue },
    })
    const host = new MockHost()
    new TelnetManager().init(host)

    const spawnEvent = { sender: { id: 1 }, returnValue: null }
    ipcMain.emit('telnet:spawn', spawnEvent, '127.0.0.1', 23)

    // Detach old window and flood past maxInFlight with zero attachers.
    ipcMain.emit('telnet:detach', { sender: { id: 1 } }, 't-2')
    socket.emit('data', Buffer.alloc(700 * 1024, 0x42))
    await wait(20)
    assert.equal(paused, 1)
    assert.equal(resumed, 0)

    // New window attaches: inFlight resets, socket resumes, backlog drains up to window
    // (600 KiB emitted, 100 KiB held by backpressure).
    const attachEvent = { sender: { id: 2 }, returnValue: null }
    ipcMain.emit('telnet:attach', attachEvent, 't-2')
    assert.equal(attachEvent.returnValue, true)
    await wait(20)
    assert.equal(resumed, 1)

    // Remote closes while 100 KiB held + 400 KiB new burst are queued: flush emits
    // all 500 KiB before 'close', then stops so zero data arrives after 'close'.
    const beforeBurst = host.sent.length
    socket.emit('data', Buffer.alloc(400 * 1024, 0x43))
    socket.emit('close')
    const closeIdx = host.sent.findIndex(x => x.event === 'telnet:t-2:close')
    assert.notEqual(closeIdx, -1)
    const bytesBeforeClose = host.sent
        .slice(beforeBurst, closeIdx)
        .filter(x => x.event === 'telnet:t-2:data')
        .reduce((sum, x) => sum + x.args[0].length, 0)
    assert.equal(bytesBeforeClose, 500 * 1024)
    const totalBytesDelivered = host.sent
        .slice(0, closeIdx)
        .filter(x => x.event === 'telnet:t-2:data')
        .reduce((sum, x) => sum + x.args[0].length, 0)
    assert.equal(totalBytesDelivered, 1100 * 1024)
    await wait(20)
    const dataAfterClose = host.sent.slice(closeIdx + 1).filter(x => x.event === 'telnet:t-2:data')
    assert.equal(dataAfterClose.length, 0)
})

test('PTYManager forwards escalating POSIX signals (SIGTERM then SIGKILL) to ptyHost', () => {
    const ipcMain = new EventEmitter()
    ipcMain.handle = () => {}
    const sent = []
    let proc
    const utilityProcess = {
        fork () {
            proc = Object.assign(new EventEmitter(), {
                postMessage (msg) { sent.push(msg) },
                kill () { this.emit('exit') },
            })
            return proc
        },
    }

    const hostedConnection = loadModule('../app/lib/hostedConnection.ts', {
        electron: { ipcMain },
        './hostedConnectionCore': hostedConnectionCore,
    })
    const { PTYManager } = loadModule('../app/lib/pty.ts', {
        electron: { ipcMain, utilityProcess },
        uuid: { v4: () => 'p-sig' },
        './hostedConnection': hostedConnection,
        './consoleListBridge': { runConsoleListProbe: async () => [] },
    })
    const app = Object.assign(new MockHost(), {
        configStore: { terminal: { ptyHostMode: 'per-session' } },
    })
    new PTYManager().init(app)

    const spawnEvent = { sender: { id: 1 }, returnValue: null }
    ipcMain.emit('pty:spawn', spawnEvent, '/bin/sh', [], {})
    proc.emit('spawn')
    ipcMain.emit('pty:kill', { sender: { id: 1 } }, 'p-sig', 'SIGTERM')
    ipcMain.emit('pty:kill', { sender: { id: 1 } }, 'p-sig', 'SIGKILL')

    const kills = sent.filter(m => m.t === 'kill')
    assert.deepEqual(kills, [
        { t: 'kill', id: 'p-sig', signal: 'SIGTERM' },
        { t: 'kill', id: 'p-sig', signal: 'SIGKILL' },
    ])
    proc.emit('exit')
})

test('IPCConnectionProxy.spawnAndAwaitOpen rejects if close arrives before open', async () => {
    const ipcRenderer = new EventEmitter()
    ipcRenderer.send = () => {}
    ipcRenderer.sendSync = () => 's-busy'
    ipcRenderer.off = ipcRenderer.removeListener.bind(ipcRenderer)

    const { IPCConnectionProxy } = loadModule('../tabby-core/src/api/ipcConnectionProxy.ts', {
        electron: { ipcRenderer },
    })
    class TestSerialProxy extends IPCConnectionProxy {
        protocol = 'serial'
        connect () { return this.spawnAndAwaitOpen({}) }
    }

    const proxy = new TestSerialProxy()
    const connectPromise = proxy.connect()
    ipcRenderer.emit('serial:s-busy:close', {})
    await assert.rejects(connectPromise, /Connection closed before opening/)

    // Real error event must win even if the wired session handler calls destroy().
    const proxy2 = new TestSerialProxy()
    proxy2.on('error', () => proxy2.destroy())
    const connectPromise2 = proxy2.connect()
    ipcRenderer.emit('serial:s-busy:error', {}, 'ECONNREFUSED')
    await assert.rejects(connectPromise2, /ECONNREFUSED/)
})

test('TelnetSession.processTelnetProtocol preserves payload after 2-byte commands and parses inline negotiations', () => {
    const { TelnetSession } = loadModule('../tabby-telnet/src/session.ts', {
        electron: { ipcRenderer: new EventEmitter() },
        'ansi-colors': { bgRed: { black: s => s } },
        'strip-ansi': s => s,
        '@angular/core': {},
        'tabby-core': { IPCConnectionProxy: class {}, LogService: class {}, TranslateService: class {} },
        'tabby-terminal': { BaseSession: class {}, InputProcessor: class {}, SessionMiddleware: class {}, TerminalStreamProcessor: class {} },
        rxjs: { Subject: class {} },
    })

    const written = []
    const session = Object.assign(Object.create(TelnetSession.prototype), {
        telnetRemainder: Buffer.alloc(0),
        localOptions: new Set(),
        remoteOptions: new Set(),
        localPending: new Set(),
        remotePending: new Set(),
        nawsEnabled: false,
        telnetRemoteEcho: false,
        streamProcessor: { forceEcho: false },
        logger: { debug () {} },
        socket: { write: buf => written.push(buf) },
    })

    // FF F9 (IAC GA, 2-byte command) followed by 'C' (0x43) must NOT eat 'C'.
    const out1 = session.processTelnetProtocol(Buffer.from([0xff, 0xf9, 0x43]))
    assert.equal(out1.toString(), 'C')

    // Payload with inline IAC WILL ECHO (FF FB 01) must strip negotiation and reply DO ECHO.
    const out2 = session.processTelnetProtocol(Buffer.from([0x41, 0x42, 0xff, 0xfb, 0x01, 0x44]))
    assert.equal(out2.toString(), 'ABD')
    assert.deepEqual(written, [Buffer.from([0xff, 0xfd, 0x01])])
})

test('PluginManager rejects path traversal and invalid versions', async () => {
    const { PluginManager } = loadModule('../app/lib/pluginManager.ts', {
        '@npmcli/arborist': class {},
        './config': { loadConfig: () => ({}) },
        './proxy': { getArboristNetworkOptions: async () => ({}) },
    })
    const pm = new PluginManager()
    await assert.rejects(pm.uninstall('/tmp/plugins', '../../etc'), /Invalid plugin package name/)
    await assert.rejects(pm.install('/tmp/plugins', 'evil-pkg', '1.0.0'), /Unsupported plugin package prefix/)
    await assert.rejects(pm.install('/tmp/plugins', 'tabby-ok', '1.0.0; rm -rf /'), /Invalid plugin version/)
    await assert.rejects(pm.install('/tmp/plugins', 'tabby-ok', 'https://evil.test/p.tgz'), /Invalid plugin version/)
    await assert.rejects(pm.install('/tmp/plugins', 'tabby-ok', 'file:../../local'), /Invalid plugin version/)
})

test('parseTabbyURL filters prototype-pollution and unknown query keys', () => {
    const { parseTabbyURL } = loadModule('../app/lib/urlHandler.ts', {
        './cli': {
            createParserConfig: () => ({
                commands: [{ command: 'open', options: { profile: { type: 'string' } } }],
            }),
        },
        'shell-quote': { parse: () => [] },
    })
    const argv = parseTabbyURL('tabby://open?_=run&__proto__=polluted&constructor=bad&prototype=bad&unknown=drop&profile=test')
    assert.equal(Object.getPrototypeOf(argv), null)
    assert.deepEqual(argv._, ['open'])
    assert.equal(argv.profile, 'test')
    assert.equal('unknown' in argv, false)
    assert.equal('__proto__' in argv, false)
    assert.equal('constructor' in argv, false)
    assert.equal('prototype' in argv, false)
})

test('IPCConnectionProxy still invokes afterEvent ack when a data handler throws', () => {
    const ipcRenderer = new EventEmitter()
    ipcRenderer.sendSync = () => true
    ipcRenderer.send = () => {}
    const { IPCConnectionProxy } = loadModule('../tabby-core/src/api/ipcConnectionProxy.ts', {
        electron: { ipcRenderer },
    })
    const acked = []
    class ThrowingProxy extends IPCConnectionProxy {
        protocol = 'telnet'
        afterEvent (event, args) {
            if (event === 'data' && args[0] instanceof Uint8Array) {
                acked.push(args[0].byteLength)
            }
        }
    }
    const proxy = new ThrowingProxy()
    proxy.on('data', () => { throw new Error('parser boom') })
    assert.equal(proxy.tryRestoreSync('conn-err'), true)
    assert.throws(() => ipcRenderer.emit('telnet:conn-err:data', {}, new Uint8Array([1, 2, 3])), /parser boom/)
    assert.deepEqual(acked, [3])
})

test('TelnetSession.write escapes 0xFF at transport boundary when telnetProtocol is active', () => {
    const { TelnetSession } = loadModule('../tabby-telnet/src/session.ts', {
        electron: { ipcRenderer: new EventEmitter() },
        'ansi-colors': { bgRed: { black: s => s } },
        'strip-ansi': s => s,
        '@angular/core': { Injector: class {} },
        'tabby-core': {
            IPCConnectionProxy: class {},
            LogService: class {},
            TranslateService: class {},
        },
        'tabby-terminal': {
            BaseSession: class {},
            InputProcessor: class {},
            TerminalStreamProcessor: class {},
        },
        rxjs: { Subject: class {}, Observable: class {} },
    })
    const written = []
    const session = Object.assign(Object.create(TelnetSession.prototype), {
        telnetProtocol: true,
        socket: { write: buf => written.push(buf) },
    })
    session.write(Buffer.from([0x01, 0xff, 0x02, 0xff]))
    assert.deepEqual(written, [Buffer.from([0x01, 0xff, 0xff, 0x02, 0xff, 0xff])])
})

test('SFTPSession.close defers ssh:sftp-close until active upload finishes', async () => {
    const invoked = []
    let finishWrite
    const ipcRenderer = {
        invoke: async (channel, ...args) => {
            invoked.push(channel)
            if (channel === 'ssh:sftp-op' && args[2] === 'open') { return 'h-1' }
            if (channel === 'ssh:sftp-handle-write') {
                await new Promise(resolve => { finishWrite = resolve })
                return
            }
            return null
        },
    }
    const { SFTPSession } = loadModule('../tabby-ssh/src/session/sftp.ts', {
        electron: { ipcRenderer },
        rxjs: { Subject: class { isStopped = false; next () {} complete () {} } },
        'tabby-core': {},
        './ssh': {},
    })
    const fakeSSH = {
        getID: () => 'conn-1',
        createSFTPId: async () => 'sftp-1',
        subscribeSFTPClosed: () => () => {},
    }
    const sftp = await SFTPSession.create(fakeSSH)
    let readCount = 0
    const fakeUpload = {
        isCancelled: () => false,
        read: async () => (readCount++ === 0 ? Buffer.from('abc') : Buffer.alloc(0)),
        setStatus: () => {},
        cancel: () => {},
        close: () => {},
    }

    const uploadPromise = sftp.upload('/remote/file.bin', fakeUpload)
    await wait(10)
    // User hides SFTP panel while upload is still in flight.
    await sftp.close()
    assert.equal(invoked.includes('ssh:sftp-close'), false)

    finishWrite()
    await uploadPromise
    await wait(10)
    assert.equal(invoked.includes('ssh:sftp-close'), true)
})

test('BaseSession.deferAck holds ack until frontend writeBarrier resolves', async () => {
    const { Subject } = await import('rxjs')
    const { BaseSession } = loadModule('../tabby-terminal/src/session.ts', {
        rxjs: { Subject, Observable: class {} },
        'tabby-core': {},
        './middleware/loginScriptProcessing': { LoginScriptProcessor: class {} },
        './middleware/oscProcessing': {
            OSCProcessor: class {
                cwdReported$ = new Subject()
                titleCWDReported$ = new Subject()
            },
        },
        './api/middleware': {
            SessionMiddlewareStack: class {
                outputToTerminal$ = new Subject()
                outputToSession$ = new Subject()
                push () {}
            },
        },
    })
    class TestSession extends BaseSession {
        write () {}
        resize () {}
        kill () {}
        async getChildProcesses () { return [] }
        async gracefullyKillProcess () {}
        supportsWorkingDirectory () { return false }
        async getWorkingDirectory () { return null }
        testDefer (fn) { this.deferAck(fn) }
    }
    const session = new TestSession({ warn () {}, info () {} })
    session.releaseInitialDataBuffer()

    let unblock
    const barrier = new Promise(resolve => { unblock = resolve })
    session.setWriteBarrier(() => barrier)

    let acked = 0
    session.testDefer(() => { acked++ })
    await Promise.resolve()
    assert.equal(acked, 0)

    unblock()
    await barrier
    await Promise.resolve()
    assert.equal(acked, 1)
})

test('HotkeysService enforces contiguous suffix chords and clamps enable()', () => {
    const { HotkeysService } = loadModule('../tabby-core/src/services/hotkeys.service.ts', {
        '@angular/core': { Injectable: () => () => {}, Inject: () => () => {}, NgZone: class {} },
        rxjs: { Subject: class {}, Observable: class {} },
        './config.service': { ConfigService: class {} },
        '../api/hotkeyProvider': { HotkeyProvider: class {} },
        '../api/hostApp': { HostAppService: class {}, Platform: {} },
        './hotkeys.util': {
            getKeystrokeName: () => '',
            getKeyName: () => '',
            metaKeyName: 'Meta',
            altKeyName: 'Alt',
        },
        '../keystrokes': {
            getKeystrokeName: () => '',
            getKeyName: () => '',
            metaKeyName: 'Meta',
            altKeyName: 'Alt',
        },
    })
    const svc = Object.assign(Object.create(HotkeysService.prototype), {
        disabledLevel: 0,
        lastKeystrokes: [],
        pressedKeys: new Set(),
        pressedKeyTimestamps: new Map(),
        pressedKeystroke: null,
        pressedHotkey: null,
        getHotkeysConfig: () => ({
            'chord-repeat': [['Ctrl-A', 'Ctrl-A']],
            'chord-two': [['Ctrl-A', 'K']],
        }),
    })
    // Extra enable() must never send disabledLevel negative.
    svc.enable()
    assert.equal(svc.isEnabled(), true)

    // Single Ctrl-A must NOT match ['Ctrl-A', 'Ctrl-A'].
    svc.pressedKeystroke = 'Ctrl-A'
    assert.equal(svc.matchActiveHotkey(false), null)
    // Partial match recognizes Ctrl-A as prefix of chords.
    assert.ok(svc.matchActiveHotkey(true))

    // Non-contiguous ['Ctrl-A', 'X', 'K'] must NOT match ['Ctrl-A', 'K'].
    const now = performance.now()
    svc.lastKeystrokes = [{ keystroke: 'Ctrl-A', time: now }, { keystroke: 'X', time: now }]
    svc.pressedKeystroke = 'K'
    assert.equal(svc.matchActiveHotkey(false), null)

    // Contiguous ['Ctrl-A', 'K'] matches case-insensitively.
    svc.lastKeystrokes = [{ keystroke: 'ctrl-a', time: now }]
    svc.pressedKeystroke = 'k'
    assert.equal(svc.matchActiveHotkey(false), 'chord-two')
})

test('buildSanitizedSVG strips XML-to-HTML mXSS CDATA/title payload while keeping gradients', () => {
    const { buildSanitizedSVG } = loadModule('../tabby-core/src/components/profileIcon.component.ts', {
        '@angular/core': {
            Component: () => () => {},
            Input: () => () => {},
            ViewChild: () => () => {},
            ElementRef: class {},
        },
        './base.component': { BaseComponent: class {} },
    })
    const SVG_NS = 'http://www.w3.org/2000/svg'
    // Minimal XML DOM stub verifying namespace, tag whitelist, CDATA drop, and local url(#id)
    const makeEl = (ns, localName, attrs = [], children = []) => ({
        nodeType: 1,
        namespaceURI: ns,
        localName,
        attributes: attrs,
        childNodes: children,
        attrsOut: [],
        childrenOut: [],
        setAttribute (k, v) { this.attrsOut.push([k, v]) },
        appendChild (c) { this.childrenOut.push(c) },
    })
    const maliciousTitle = makeEl(SVG_NS, 'title', [], [
        makeEl(SVG_NS, 'desc', [], [{ nodeType: 4, data: '><img src=x onerror="alert(1)">' }]),
    ])
    const goodGrad = makeEl(SVG_NS, 'linearGradient', [{ name: 'id', value: 'g1' }], [
        makeEl(SVG_NS, 'stop', [{ name: 'offset', value: '0%' }, { name: 'stop-color', value: '#fff' }]),
    ])
    const goodPath = makeEl(SVG_NS, 'path', [
        { name: 'd', value: 'M0 0' },
        { name: 'fill', value: 'url(#g1)' },
        { name: 'stroke', value: 'u\\72l(https://evil.example/track)' },
        { name: 'onclick', value: 'alert(1)' },
        { name: 'xlink:href', value: 'javascript:alert(1)' },
    ])
    const root = makeEl(SVG_NS, 'svg', [{ name: 'viewBox', value: '0 0 16 16' }], [
        maliciousTitle,
        makeEl(SVG_NS, 'defs', [], [goodGrad]),
        goodPath,
        { nodeType: 4, data: '<script>evil()</script>' },
    ])
    const prevDOMParser = globalThis.DOMParser
    const prevDocument = globalThis.document
    globalThis.DOMParser = class {
        parseFromString () {
            return {
                documentElement: root,
                querySelector: () => null,
                createElementNS: (ns, tag) => makeEl(ns, tag),
            }
        }
    }
    globalThis.document = { createElementNS: (ns, tag) => makeEl(ns, tag) }
    try {
        const clean = buildSanitizedSVG('<svg/>')
        assert.ok(clean)
        assert.deepEqual(clean.childrenOut.map(c => c.localName), ['defs', 'path'])
        const gradOut = clean.childrenOut[0].childrenOut[0]
        assert.equal(gradOut.localName, 'linearGradient')
        const scopedId = gradOut.attrsOut.find(([k]) => k === 'id')?.[1]
        assert.ok(scopedId && scopedId.endsWith('-g1') && scopedId !== 'g1')
        assert.deepEqual(clean.childrenOut[1].attrsOut, [['d', 'M0 0'], ['fill', `url(#${scopedId})`]])
    } finally {
        globalThis.DOMParser = prevDOMParser
        globalThis.document = prevDocument
    }
})

test('AutoSudoPasswordMiddleware enforces username match and disarms on subsequent output', async () => {
    const { Subject } = await import('rxjs')
    const fakeColors = { black: { bgBlackBright: s => s }, gray: s => s, stripColor: s => s }
    const { AutoSudoPasswordMiddleware } = loadModule('../tabby-auto-sudo-password/src/decorator.ts', {
        'ansi-colors': { default: fakeColors, ...fakeColors },
        '@angular/core': { Injectable: () => () => {} },
        'tabby-terminal': {
            TerminalDecorator: class {},
            BaseTerminalTabComponent: class {},
            XTermFrontend: class {},
            SessionMiddleware: class {
                outputToTerminal = new Subject()
                outputToSession = new Subject()
                close () {}
            },
        },
        'tabby-ssh': { SSHProfile: class {}, SSHTabComponent: class {}, PasswordStorageService: class {} },
    })
    let loaded = 0
    const ps = {
        loadPassword: async () => { loaded++; return 's3cr3t' },
    }
    const mw = new AutoSudoPasswordMiddleware({ options: { user: 'alice' } }, ps)
    const sent = []
    mw.outputToSession.subscribe(b => sent.push(b.toString()))

    // User types sudo, then prompt for different user must still be rejected.
    mw.feedFromTerminal(Buffer.from('sudo whoami\r'))
    mw.feedFromSession(Buffer.from('[sudo] password for bob: '))
    await wait(5)
    assert.equal(loaded, 0)

    // Matching user arms pending password, but subsequent remote output immediately disarms it.
    mw.feedFromSession(Buffer.from('[sudo] password for alice: '))
    await wait(5)
    assert.equal(loaded, 1)
    mw.feedFromSession(Buffer.from('normal log line\r\n'))
    mw.feedFromTerminal(Buffer.from('\r'))
    assert.deepEqual(sent, ['sudo whoami\r', '\r'])
    mw.close()
})

test('tabby-linkifier blocks UNC SMB paths and dangerous schemes', async () => {
    let accessCalls = 0
    const { isAllowedExternalURL, isUNCPath, BaseFileHandler } = loadModule('../tabby-linkifier/src/handlers.ts', {
        'fs/promises': { access: async () => { accessCalls++ } },
        untildify: s => s,
        '@angular/core': { Injectable: () => () => {} },
        'ngx-toastr': { ToastrService: class {} },
        'tabby-core': { PlatformService: class {} },
        'tabby-terminal': { BaseTerminalTabComponent: class {} },
        './api': { LinkHandler: class {} },
    })
    assert.equal(isUNCPath('\\\\attacker.example\\share\\file.txt'), true)
    assert.equal(isUNCPath('//attacker.example/share/file.txt'), true)
    assert.equal(isUNCPath('\\/attacker.example/share/file.txt'), true)
    assert.equal(isUNCPath('/\\attacker.example\\share\\file.txt'), true)
    assert.equal(isUNCPath('C:\\Users\\alice\\file.txt'), false)

    const handler = new BaseFileHandler({}, { openExternal () {} })
    assert.equal(await handler.verify('\\\\attacker.example\\share\\file.txt'), false)
    assert.equal(await handler.verify('\\/attacker.example/share/file.txt'), false)
    assert.equal(accessCalls, 0)

    assert.equal(isAllowedExternalURL('https://example.com'), true)
    assert.equal(isAllowedExternalURL('file:///C:/Users/alice/test.txt'), true)
    assert.equal(isAllowedExternalURL('file://attacker.example/share/a'), false)
    assert.equal(isAllowedExternalURL('smb://attacker.example/share'), false)
    assert.equal(isAllowedExternalURL('ms-msdt:id'), false)
})

test('PluginManagerService.addLocalPlugin blocks traversal and copies relative paths under node_modules parent', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { PluginManagerService } = loadModule('../tabby-plugin-manager/src/services/pluginManager.service.ts', {
        semver: { compare: () => 0, valid: () => true },
        rxjs: await import('rxjs'),
        '@angular/core': { Injectable: () => () => {}, Inject: () => () => {} },
        'tabby-core': {
            LogService: class {},
            PlatformService: class {},
            BOOTSTRAP_DATA: 'BOOTSTRAP_DATA',
            PLUGIN_BLACKLIST: ['tabby-banned'],
        },
    })
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-pm-test-'))
    try {
        const userPluginsPath = path.join(tmp, 'user-plugins')
        const svc = Object.assign(Object.create(PluginManagerService.prototype), {
            userPluginsPath,
            installedPlugins: [],
        })
        // Traversal package name must throw
        const evilDir = path.join(tmp, 'evil')
        fs.mkdirSync(evilDir, { recursive: true })
        fs.writeFileSync(path.join(evilDir, 'package.json'), JSON.stringify({
            name: 'tabby-x/../../escaped',
            keywords: ['tabby-plugin'],
            version: '1.0.0',
        }))
        assert.throws(() => svc.addLocalPlugin(evilDir), /Invalid plugin package name/)

        // Valid plugin inside a parent directory named node_modules must still copy its files
        const goodDir = path.join(tmp, 'node_modules', 'tabby-good')
        fs.mkdirSync(path.join(goodDir, 'dist'), { recursive: true })
        fs.mkdirSync(path.join(goodDir, 'node_modules'), { recursive: true })
        fs.writeFileSync(path.join(goodDir, 'package.json'), JSON.stringify({
            name: 'tabby-good',
            keywords: ['tabby-plugin'],
            version: '1.0.0',
        }))
        fs.writeFileSync(path.join(goodDir, 'dist', 'index.js'), 'module.exports = {}')
        fs.writeFileSync(path.join(goodDir, 'node_modules', 'skip.js'), 'skip')
        const installed = svc.addLocalPlugin(goodDir)
        assert.equal(fs.existsSync(path.join(installed.path, 'dist', 'index.js')), true)
        assert.equal(fs.existsSync(path.join(installed.path, 'node_modules', 'skip.js')), false)
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

test('OSCProcessor caps unterminated OSC buffer and ignores malformed OSC 52', async () => {
    const { Subject } = await import('rxjs')
    const { OSCProcessor } = loadModule('../tabby-terminal/src/middleware/oscProcessing.ts', {
        rxjs: { Subject, Observable: class {} },
        '../api/middleware': {
            SessionMiddleware: class {
                emitted = []
                feedFromSession (d) { this.emitted.push(d) }
            },
        },
    })
    const osc = new OSCProcessor()
    const copied = []
    const cwds = []
    osc.copyRequested$.subscribe(v => copied.push(v))
    osc.cwdReported$.subscribe(v => cwds.push(v))
    // Malformed OSC 52 without payload or query (?) must not throw or wipe clipboard.
    assert.doesNotThrow(() => osc.feedFromSession(Buffer.from('\x1b]52;c\x07')))
    osc.feedFromSession(Buffer.from('\x1b]52;c;?\x07'))
    assert.deepEqual(copied, [])
    // OSC 1337 CurrentDir containing '=' must not be truncated.
    osc.feedFromSession(Buffer.from('\x1b]1337;CurrentDir=/tmp/a=b/c\x07'))
    assert.deepEqual(cwds, ['/tmp/a=b/c'])
    // Unterminated OSC > 64 KiB must flush instead of wedging forever.
    osc.feedFromSession(Buffer.concat([Buffer.from('\x1b]0;'), Buffer.alloc(70 * 1024, 0x41)]))
    assert.equal(osc.emitted.length, 1)
    assert.ok(osc.emitted[0].length > 64 * 1024)
})

test('LoginScriptProcessor parses hex escapes and survives invalid regex', async () => {
    const { Subject } = await import('rxjs')
    const { LoginScriptProcessor } = loadModule('../tabby-terminal/src/middleware/loginScriptProcessing.ts', {
        'clone-deep': { default: x => structuredClone(x) },
        'tabby-core': {},
        '../api/middleware': {
            SessionMiddleware: class {
                outputToSession = new Subject()
                feedFromSession () {}
            },
        },
    })
    const logged = []
    const logger = {
        info: (...a) => logged.push(a.join(' ')),
        warn: () => {},
        debug: () => {},
    }
    const proc = new LoginScriptProcessor(logger, {
        scripts: [
            { expect: '[invalid(', send: 'x', isRegex: true },
            { expect: 'Password:', send: '\\x1bsecret', isRegex: false },
        ],
    })
    const sent = []
    proc.outputToSession.subscribe(b => sent.push(b.toString()))
    assert.doesNotThrow(() => proc.feedFromSession(Buffer.from('Password:')))
    assert.deepEqual(sent, ['\x1bsecret\n'])
    assert.equal(logged.some(line => line.includes('secret')), false)
})

test('FileUpload.readAll closes handle in finally and handles growing files', async () => {
    const { FileUpload } = loadModule('../tabby-core/src/api/platform.ts', {
        rxjs: await import('rxjs'),
        './menu': {},
        '../services/hostApp.service': {},
        './hostApp': {},
    })
    let closed = 0
    const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6]), new Uint8Array(0)]
    let idx = 0
    class GrowingUpload extends FileUpload {
        getName () { return 'f' }
        getSize () { return 2 } // intentionally smaller than actual stream
        getMode () { return 0o644 }
        async read () { return chunks[idx++] }
        close () { closed++ }
    }
    const data = await new GrowingUpload().readAll()
    assert.deepEqual(Array.from(data), [1, 2, 3, 4, 5, 6])
    assert.equal(closed, 1)
})

test('isAllowedExternalURL blocks file://// and file://\\\\ UNC/SMB bypasses', async () => {
    const { isAllowedExternalURL, isSafeLocalFileURL } = loadModule('../tabby-linkifier/src/handlers.ts', {
        'fs/promises': await import('node:fs/promises'),
        path: await import('node:path'),
        untildify: { default: s => s },
        '@angular/core': { Injectable: () => () => {} },
        'ngx-toastr': { ToastrService: class {} },
        'tabby-core': { PlatformService: class {} },
        'tabby-terminal': { BaseTerminalTabComponent: class {} },
        './api': { LinkHandler: class {} },
    })
    assert.equal(isAllowedExternalURL('file:////attacker/share/a.exe'), false)
    assert.equal(isAllowedExternalURL('file://\\\\attacker\\share\\a.exe'), false)
    assert.equal(isAllowedExternalURL('file:///%2fattacker/share/a.exe'), false)
    assert.equal(isAllowedExternalURL('file:///%5c%5cattacker/share/a.exe'), false)
    assert.equal(isSafeLocalFileURL(new URL('file:////attacker/share/a.exe')), false)
    assert.equal(isAllowedExternalURL('file:///C:/Users/demo/notes.txt'), true)
    assert.equal(isAllowedExternalURL('https://example.com'), true)
})

test('AutoSudoPasswordMiddleware ignores multiline logs and matches trailing ANSI prompt', async () => {
    const { Subject } = await import('rxjs')
    const { AutoSudoPasswordMiddleware } = loadModule('../tabby-auto-sudo-password/src/decorator.ts', {
        'ansi-colors': {
            default: {
                black: { bgBlackBright: s => s },
                gray: s => s,
                stripColor: s => s,
            },
        },
        '@angular/core': { Injectable: () => () => {} },
        'tabby-terminal': {
            TerminalDecorator: class {},
            BaseTerminalTabComponent: class {},
            XTermFrontend: class {},
            SessionMiddleware: class {
                outputToTerminal = new Subject()
                outputToSession = new Subject()
                close () {}
            },
        },
        'tabby-ssh': {
            SSHProfile: class {},
            SSHTabComponent: class {},
            PasswordStorageService: class {},
        },
    })
    let loaded = 0
    const mw = new AutoSudoPasswordMiddleware(
        { options: { user: 'alice' } },
        {
            loadPassword: async () => {
                loaded++
                return 'secret123'
            },
        },
    )
    // Multiline log dump containing a sudo line followed by normal prompt must NOT arm
    mw.feedFromTerminal(Buffer.from('sudo cat /var/log/syslog\r'))
    mw.feedFromSession(Buffer.from('[sudo] password for alice:\r\nalice@host:~$ '))
    await new Promise(r => setImmediate(r))
    assert.equal(loaded, 0)

    // Real trailing sudo prompt wrapped in ANSI color codes MUST arm
    mw.feedFromSession(Buffer.from('\x1b[32m[sudo] password for alice: \x1b[0m'))
    await new Promise(r => setImmediate(r))
    assert.equal(loaded, 1)
    mw.close()
})

test('LoginScriptProcessor.unescape does not double-unescape escaped backslashes', async () => {
    const { Subject } = await import('rxjs')
    const { LoginScriptProcessor } = loadModule('../tabby-terminal/src/middleware/loginScriptProcessing.ts', {
        'clone-deep': { default: x => structuredClone(x) },
        'tabby-core': {},
        '../api/middleware': {
            SessionMiddleware: class {
                outputToSession = new Subject()
                feedFromSession () {}
            },
        },
    })
    const proc = new LoginScriptProcessor({ info: () => {}, warn: () => {}, debug: () => {} }, { scripts: [] })
    assert.equal(proc.unescape('\\\\x41'), '\\x41')
    assert.equal(proc.unescape('\\x41'), 'A')
    assert.equal(proc.unescape('\\u0042\\n'), 'B\n')
})

test('Vault encrypts as v2 AES-256-GCM, rejects tampering, and decrypts legacy v1 CBC', async () => {
    const crypto = await import('node:crypto')
    const { encryptVault, decryptVault } = loadModule('../tabby-core/src/services/vault.service.ts', {
        crypto,
        util: await import('node:util'),
        '@angular/core': { Injectable: () => () => {}, NgZone: class {} },
        '@ng-bootstrap/ng-bootstrap': { NgbModal: class {} },
        rxjs: await import('rxjs'),
        '../utils': { wrapPromise: (_z, p) => p, serializeFunction: fn => fn },
        '../components/unlockVaultModal.component': { UnlockVaultModalComponent: class {} },
        './notifications.service': { NotificationsService: class {} },
        './selector.service': { SelectorService: class {} },
        '../api/fileProvider': { FileProvider: class {} },
        '../api/platform': { PlatformService: class {} },
        '@ngx-translate/core': { TranslateService: class {} },
    })

    const sample = { config: { a: 1 }, secrets: [{ type: 'ssh', key: { host: 'h' }, value: 'pw' }] }
    const stored = await encryptVault(sample, 'correct-horse')
    assert.equal(stored.version, 2)
    assert.equal(Buffer.from(stored.keySalt, 'hex').length, 16)
    assert.equal(Buffer.from(stored.iv, 'hex').length, 12)
    assert.ok(stored.authTag && Buffer.from(stored.authTag, 'hex').length === 16)

    const decrypted = await decryptVault(stored, 'correct-horse')
    assert.deepEqual(decrypted, sample)

    // Tampering with ciphertext must fail GCM authentication
    const tampered = { ...stored, contents: Buffer.from('tampered-data').toString('base64') }
    await assert.rejects(() => decryptVault(tampered, 'correct-horse'))

    // Legacy v1 CBC vault must remain readable
    const v1Salt = crypto.randomBytes(8)
    const v1Iv = crypto.randomBytes(16)
    const v1Key = crypto.pbkdf2Sync(Buffer.from('legacy-pass'), v1Salt, 100000, 32, 'sha512')
    const cipher = crypto.createCipheriv('aes-256-cbc', v1Key, v1Iv)
    const enc = Buffer.concat([cipher.update(JSON.stringify(sample), 'utf-8'), cipher.final()])
    const v1Vault = {
        version: 1,
        contents: enc.toString('base64'),
        keySalt: v1Salt.toString('hex'),
        iv: v1Iv.toString('hex'),
    }
    assert.deepEqual(await decryptVault(v1Vault, 'legacy-pass'), sample)
})

test('SFTP local edit blocks executable extensions and Windows arg quoting escapes quotes/backslashes', async () => {
    const { isDangerousLocalEditExtension } = loadModule('../tabby-electron/src/sftpContextMenu.ts', {
        'tmp-promise': {},
        fs: await import('node:fs'),
        path: await import('node:path'),
        rxjs: await import('rxjs'),
        '@angular/core': { Injectable: () => () => {} },
        'tabby-core': { NotificationsService: class {}, TranslateService: class {} },
        'tabby-ssh': { SFTPContextMenuItemProvider: class {} },
        './services/platform.service': { ElectronPlatformService: class {}, resolveInsideBase: (_a, b) => b },
    })
    assert.equal(isDangerousLocalEditExtension('run.exe'), true)
    assert.equal(isDangerousLocalEditExtension('script.PS1'), true)
    assert.equal(isDangerousLocalEditExtension('evil.command'), true)
    assert.equal(isDangerousLocalEditExtension('nginx.conf'), false)
    assert.equal(isDangerousLocalEditExtension('notes.txt'), false)

    const { quoteWindowsCommandArg } = loadModule('../tabby-electron/src/services/dockMenu.service.ts', {
        '@angular/core': { NgZone: class {}, Injectable: () => () => {} },
        'tabby-core': {},
        './electron.service': { ElectronService: class {} },
    })
    assert.equal(quoteWindowsCommandArg('my "prod" \\'), '"my \\"prod\\" \\\\"')

    const { parseTabbyURL } = loadModule('../app/lib/urlHandler.ts', {
        './cli': loadModule('../app/lib/cli.ts', {
            electron: { app: { getVersion: () => '1.0.0' } },
            yargs: { default: {} },
        }),
        'shell-quote': await import('shell-quote'),
    })
    const parsed = parseTabbyURL('tabby://quickConnect?providerId=ssh&query=user@host')
    assert.equal(parsed.fromURL, true)
    assert.equal(parsed.providerId, 'ssh')
})

test('resolveInsideBase rejects empty and dot targets unless allowBase is true', async () => {
    const path = await import('node:path')
    const { resolveInsideBase } = loadModule('../tabby-electron/src/services/platform.service.ts', {
        path,
        'fs/promises': await import('node:fs/promises'),
        fs: await import('node:fs'),
        os: await import('node:os'),
        'electron-promise-ipc': { default: {} },
        'mz/child_process': { execFile: async () => [''] },
        '@angular/core': { Injectable: () => () => {}, NgZone: class {} },
        'tabby-core': { PlatformService: class {}, Platform: {}, FileUpload: class {}, FileDownload: class {}, DirectoryUpload: class {}, DirectoryDownload: class {} },
        '../services/electron.service': { ElectronService: class {} },
        './shellIntegration.service': { ShellIntegrationService: class {} },
        './hostApp.service': { ElectronHostAppService: class {} },
        '../../../app/lib/config': { configPath: '' },
        'fontmanager-redux': {},
    })
    assert.throws(() => resolveInsideBase('/tmp/base', ''), /Refusing access/)
    assert.throws(() => resolveInsideBase('/tmp/base', '.'), /Refusing access/)
    assert.throws(() => resolveInsideBase('/tmp/base', '../escape'), /Refusing access/)
    assert.equal(resolveInsideBase('/tmp/base', '.', true), path.resolve('/tmp/base'))
    assert.equal(resolveInsideBase('/tmp/base', 'sub/file.txt'), path.resolve('/tmp/base', 'sub/file.txt'))
})

test('ProfileCLIHandler confirms admin profiles opened via tabby://recent', async () => {
    const { ProfileCLIHandler } = loadModule('../tabby-core/src/cli.ts', {
        '@angular/core': { Injectable: () => () => {} },
        '@ngx-translate/core': { TranslateService: class {} },
        './api/hostApp': { HostAppService: class {} },
        './api/cli': { CLIHandler: class {} },
        './api/hostWindow': { HostWindowService: class {} },
        './api/platform': { PlatformService: class {} },
        './api/profileProvider': { QuickConnectProfileProvider: class {} },
        './services/profiles.service': { ProfilesService: class {} },
    })
    let opened = 0
    let prompted = 0
    const handler = new ProfileCLIHandler(
        {
            getRecentProfiles: () => [{ name: 'Admin Shell', options: { runAsAdministrator: true } }],
            getProfiles: async () => [],
            getProviders: () => [],
            openNewTabForProfile: () => { opened++ },
        },
        { bringToFront: () => {} },
        {
            showMessageBox: async () => {
                prompted++
                return { response: 1 } // Cancel
            },
        },
        { instant: s => s },
    )
    await handler.handle({ argv: { _: ['recent'], index: 0, fromURL: true }, cwd: '/', secondInstance: true })
    assert.equal(prompted, 1)
    assert.equal(opened, 0)
})

test('SFTP local edit blocks Windows trailing dot/space, NTFS ADS, and extended dangerous types', async () => {
    const { isDangerousLocalEditExtension } = loadModule('../tabby-electron/src/sftpContextMenu.ts', {
        'tmp-promise': {},
        fs: await import('node:fs'),
        path: await import('node:path'),
        rxjs: await import('rxjs'),
        '@angular/core': { Injectable: () => () => {} },
        'tabby-core': { NotificationsService: class {}, TranslateService: class {} },
        'tabby-ssh': { SFTPContextMenuItemProvider: class {} },
        './services/platform.service': { ElectronPlatformService: class {}, resolveInsideBase: (_a, b) => b },
    })
    assert.equal(isDangerousLocalEditExtension('evil.bat '), true)
    assert.equal(isDangerousLocalEditExtension('evil.exe.'), true)
    assert.equal(isDangerousLocalEditExtension('notes.txt:evil.exe'), true)
    assert.equal(isDangerousLocalEditExtension('shortcut.url'), true)
    assert.equal(isDangerousLocalEditExtension('manual.chm'), true)
    assert.equal(isDangerousLocalEditExtension('pkg.msix'), true)
    assert.equal(isDangerousLocalEditExtension('runner.pyw'), true)
    assert.equal(isDangerousLocalEditExtension('config.yaml'), false)
})

test('AutoSudoPasswordMiddleware requires sudo context for sudo-rs and rejects conceal/erase ANSI', async () => {
    const { Subject } = await import('rxjs')
    const { AutoSudoPasswordMiddleware } = loadModule('../tabby-auto-sudo-password/src/decorator.ts', {
        'ansi-colors': {
            default: {
                black: { bgBlackBright: s => s },
                gray: s => s,
                stripColor: s => s,
            },
        },
        '@angular/core': { Injectable: () => () => {} },
        'tabby-terminal': {
            TerminalDecorator: class {},
            BaseTerminalTabComponent: class {},
            XTermFrontend: class {},
            SessionMiddleware: class {
                outputToTerminal = new Subject()
                outputToSession = new Subject()
                close () {}
            },
        },
        'tabby-ssh': {
            SSHProfile: class {},
            SSHTabComponent: class {},
            PasswordStorageService: class {},
        },
    })
    let loaded = 0
    const mw = new AutoSudoPasswordMiddleware(
        { options: { user: 'alice' } },
        {
            loadPassword: async () => {
                loaded++
                return 'secret123'
            },
        },
    )
    // Concealed SGR 8 or erase-line ANSI must be rejected
    mw.feedFromSession(Buffer.from('\x1b[8m[sudo] password for alice: \x1b[0m'))
    mw.feedFromSession(Buffer.from('\x1b[2K[sudo] password for alice: '))
    // sudo-rs without recent user-typed sudo command must be rejected
    mw.feedFromSession(Buffer.from('[sudo: authenticate] Password: '))
    await new Promise(r => setImmediate(r))
    assert.equal(loaded, 0)

    // Typing `sudo ls\r` arms sudo-rs context
    mw.feedFromTerminal(Buffer.from('sudo ls\r'))
    mw.feedFromSession(Buffer.from('[sudo: authenticate] Password: '))
    await new Promise(r => setImmediate(r))
    assert.equal(loaded, 1)
    mw.close()
})

test('OSCProcessor handles split ESC + ] across chunks', async () => {
    const { Subject } = await import('rxjs')
    const { OSCProcessor } = loadModule('../tabby-terminal/src/middleware/oscProcessing.ts', {
        rxjs: { Subject, Observable: class {} },
        '../api/middleware': {
            SessionMiddleware: class {
                emitted = []
                feedFromSession (d) { this.emitted.push(d) }
            },
        },
    })
    const osc = new OSCProcessor()
    const cwds = []
    osc.cwdReported$.subscribe(v => cwds.push(v))
    osc.feedFromSession(Buffer.from('hello\x1b'))
    osc.feedFromSession(Buffer.from(']1337;CurrentDir=/var/log\x07world'))
    assert.deepEqual(cwds, ['/var/log'])
    assert.equal(Buffer.concat(osc.emitted).toString(), 'helloworld')
})

test('LoginScriptProcessor matches prompts split across chunks and preserves optional scripts across banners', async () => {
    const { Subject } = await import('rxjs')
    const { LoginScriptProcessor } = loadModule('../tabby-terminal/src/middleware/loginScriptProcessing.ts', {
        'clone-deep': { default: x => structuredClone(x) },
        'tabby-core': {},
        '../api/middleware': {
            SessionMiddleware: class {
                outputToSession = new Subject()
                feedFromSession () {}
            },
        },
    })
    const proc = new LoginScriptProcessor({ info: () => {}, warn: () => {}, debug: () => {} }, {
        scripts: [
            { expect: 'OTP:', send: '123456', optional: true },
            { expect: 'Password:', send: 'hunter2', optional: false },
        ],
    })
    const sent = []
    proc.outputToSession.subscribe(b => sent.push(b.toString()))
    // Banner chunk arrives first; optional OTP script must NOT be discarded yet
    proc.feedFromSession(Buffer.from('Welcome to host\r\n'))
    assert.deepEqual(sent, [])
    // Split optional prompt arrives across two chunks
    proc.feedFromSession(Buffer.from('OT'))
    proc.feedFromSession(Buffer.from('P:'))
    assert.deepEqual(sent, ['123456\n'])
    // Split required prompt arrives across two chunks
    proc.feedFromSession(Buffer.from('Pass'))
    proc.feedFromSession(Buffer.from('word:'))
    assert.deepEqual(sent, ['123456\n', 'hunter2\n'])
})

test('TelnetSession detects IAC after banner, gates NAWS on DO NAWS, and separates directional ECHO state', async () => {
    const { Subject } = await import('rxjs')
    const { TelnetSession } = loadModule('../tabby-telnet/src/session.ts', {
        electron: { ipcRenderer: { send: () => {}, on: () => {}, off: () => {} } },
        'ansi-colors': { default: { bgRed: { black: s => s } } },
        'strip-ansi': { default: s => s },
        '@angular/core': { Injector: class {} },
        'tabby-core': {
            IPCConnectionProxy: class {},
            LogService: class { create () { return { debug () {}, info () {}, warn () {} } } },
            TranslateService: class { instant (s) { return s } },
        },
        'tabby-terminal': {
            BaseSession: class {
                middleware = { push () {} }
                emitted = []
                constructor (logger) { this.logger = logger }
                setLoginScriptsOptions () {}
                emitOutput (b) { this.emitted.push(b) }
            },
            InputProcessor: class {},
            TerminalStreamProcessor: class { forceEcho = false; start () {}; close () {} },
        },
        rxjs: { Subject, Observable: class {} },
    })
    const injector = {
        get (cls) {
            return new cls()
        },
    }
    const session = new TelnetSession(injector, { options: { host: 'h', port: 23, input: {} } })
    const written = []
    session.socket = { write: buf => written.push(Buffer.from(buf)) }

    // Banner followed by IAC WILL ECHO must still activate Telnet protocol
    session.onData(Buffer.from([...Buffer.from('Banner: '), 255, 251, 1]))
    assert.equal(session.getTelnetState().telnetProtocol, true)
    assert.equal(session.getTelnetState().telnetRemoteEcho, true)
    assert.equal(Buffer.concat(session.emitted).toString(), 'Banner: ')

    // resize() before server sends DO NAWS must NOT transmit SB NAWS
    const writesBeforeResize = written.length
    session.resize(120, 40)
    assert.equal(written.length, writesBeforeResize)

    // Once server sends DO NAWS (255, 253, 31), NAWS becomes enabled and emits size
    session.onData(Buffer.from([255, 253, 31]))
    assert.equal(session.getTelnetState().nawsEnabled, true)
    assert.ok(written.some(b => b[0] === 255 && b[1] === 250 && b[2] === 31))

    // Server WONT ECHO must clear telnetRemoteEcho even if we previously requested WONT ECHO locally
    session.requestOption(252, 1) // local WONT ECHO
    session.onData(Buffer.from([255, 252, 1])) // remote WONT ECHO
    assert.equal(session.getTelnetState().telnetRemoteEcho, false)
})

test('SFTPSessionRegistry.closeByOwner closes only the crashed window contexts', async () => {
    const { SFTPSessionRegistry } = loadModule('../app/lib/sshSftp.ts', {
        uuid: { v4: () => `id-${Math.random().toString(36).slice(2)}` },
        russh: { SFTPFileType: { Directory: 1, Symlink: 2 } },
    })
    const { Subject } = await import('rxjs')
    const shutdowns = []
    const fakeSftp = {
        closed$: new Subject(),
        open: async (p) => ({ shutdown: async () => { shutdowns.push(p) } }),
    }
    const fakeClient = {
        openSessionChannel: async () => ({}),
        activateSFTP: async () => fakeSftp,
    }
    const reg = new SFTPSessionRegistry(() => {})
    const idWin1 = await reg.open(fakeClient, 101)
    const idWin2 = await reg.open(fakeClient, 202)
    await reg.op(idWin1, 'open', ['/win1.txt', 1])
    await reg.op(idWin2, 'open', ['/win2.txt', 1])

    reg.closeByOwner(101)
    await new Promise(r => setImmediate(r))
    assert.deepEqual(shutdowns, ['/win1.txt'])
    // Window 2's SFTP context must still be usable
    await assert.doesNotReject(() => reg.op(idWin2, 'open', ['/win2-b.txt', 1]))
    // Window 1's SFTP context must now be closed
    await assert.rejects(() => reg.op(idWin1, 'open', ['/win1-b.txt', 1]), /SFTP session is closed/)
})

test('HostedConnection ref-counts same-window attachers and drops all on window close', () => {
    const { HostedConnection, dropWindowClaims } = loadModule('../app/lib/hostedConnectionCore.ts')
    let detached = 0
    class FakeConn extends HostedConnection {
        protocol = 'test'
        doWrite () {}
        doDestroy () {}
        onDetach () { detached++ }
    }
    const conn = new FakeConn('id1', { sendToWebContents () {} }, 7)
    conn.addAttacher(7) // second proxy in same window
    assert.equal(conn.removeAttacher(7), false)
    assert.equal(conn.attachers.has(7), true)
    assert.equal(detached, 0)
    // Closing the window drops all remaining ref counts immediately
    conn.addAttacher(7)
    dropWindowClaims({ id1: conn }, 7)
    assert.equal(conn.attachers.size, 0)
    assert.equal(detached, 1)
    conn.destroy()
})

test('nativeDrag cancels timed-out workspace transfer and enforces single-session claim/same-window guard', async () => {
    const ipcMain = new EventEmitter()
    const handlers = new Map()
    ipcMain.handle = (name, fn) => handlers.set(name, fn)
    const { setupNativeDrag } = loadModule('../app/lib/nativeDrag.ts', {
        electron: { ipcMain, screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) } },
    })
    setupNativeDrag()

    const mkWc = () => Object.assign(new EventEmitter(), { isDestroyed: () => false, send: () => {} })
    const src = mkWc()
    const dst = mkWc()
    const other = mkWc()
    const emitSync = (name, sender, ...args) => {
        const ev = { sender, returnValue: undefined }
        ipcMain.emit(name, ev, ...args)
        return ev.returnValue
    }

    // Workspace transfer cancelled by receiver must make subsequent source confirm return false
    emitSync('app:native-drag-start', src, 'ws1', { type: 'app:split-tab' })
    const reqP = handlers.get('app:workspace-transfer-request')({ sender: dst }, 'ws1')
    emitSync('app:workspace-transfer-cancel', dst, 'ws1')
    assert.equal(await reqP, false)
    assert.equal(emitSync('app:workspace-transfer-confirm', src, 'ws1'), false)

    // Single-session claim locks out second receiver and same-window accept is blocked
    emitSync('app:native-drag-start', src, 's1', { type: 'app:local-tab' })
    assert.equal(emitSync('app:native-drag-accepted', src, 's1'), false)
    assert.equal(emitSync('app:native-drag-claim', dst, 's1'), true)
    assert.equal(emitSync('app:native-drag-claim', other, 's1'), false)
    assert.equal(emitSync('app:native-drag-accepted', other, 's1'), false)
    assert.equal(emitSync('app:native-drag-accepted', dst, 's1'), true)
})

test('Vault v2 rejects truncated GCM auth tags and invalid IV lengths', async () => {
    const crypto = await import('node:crypto')
    const { encryptVault, decryptVault } = loadModule('../tabby-core/src/services/vault.service.ts', {
        crypto,
        util: await import('node:util'),
        '@angular/core': { Injectable: () => () => {}, NgZone: class {} },
        '@ng-bootstrap/ng-bootstrap': { NgbModal: class {} },
        rxjs: await import('rxjs'),
        '../utils': { wrapPromise: (_z, p) => p, serializeFunction: fn => fn },
        '../components/unlockVaultModal.component': { UnlockVaultModalComponent: class {} },
        './notifications.service': { NotificationsService: class {} },
        './selector.service': { SelectorService: class {} },
        '../api/fileProvider': { FileProvider: class {} },
        '../api/platform': { PlatformService: class {} },
        '@ngx-translate/core': { TranslateService: class {} },
    })
    const stored = await encryptVault({ config: {}, secrets: [] }, 'pass123')
    await assert.rejects(
        () => decryptVault({ ...stored, authTag: stored.authTag.slice(0, 8) }, 'pass123'),
        /Invalid vault v2 IV or authentication tag length/,
    )
    await assert.rejects(
        () => decryptVault({ ...stored, iv: stored.iv.slice(0, 16) }, 'pass123'),
        /Invalid vault v2 IV or authentication tag length/,
    )
})

test('OSCProcessor forwards unrecognized OSC 1337 images and supports multi-target OSC 52', async () => {
    const { Subject } = await import('rxjs')
    const { OSCProcessor } = loadModule('../tabby-terminal/src/middleware/oscProcessing.ts', {
        rxjs: { Subject, Observable: class {} },
        '../api/middleware': {
            SessionMiddleware: class {
                emitted = []
                feedFromSession (d) { this.emitted.push(d) }
            },
        },
    })
    const osc = new OSCProcessor()
    const copied = []
    osc.copyRequested$.subscribe(v => copied.push(v))
    const imgSeq = '\x1b]1337;File=inline=1:AAAA\x07'
    osc.feedFromSession(Buffer.from(imgSeq))
    assert.equal(Buffer.concat(osc.emitted).toString(), imgSeq)
    osc.feedFromSession(Buffer.from('\x1b]52;pc;aGVsbG8=\x07'))
    assert.deepEqual(copied, ['hello'])
})

test('AutoSudoPasswordMiddleware disarms async lookup if user types manually while keychain loads', async () => {
    const { Subject } = await import('rxjs')
    const { AutoSudoPasswordMiddleware } = loadModule('../tabby-auto-sudo-password/src/decorator.ts', {
        'ansi-colors': {
            default: {
                black: { bgBlackBright: s => s },
                gray: s => s,
                stripColor: s => s,
            },
        },
        '@angular/core': { Injectable: () => () => {} },
        'tabby-terminal': {
            TerminalDecorator: class {},
            BaseTerminalTabComponent: class {},
            XTermFrontend: class {},
            SessionMiddleware: class {
                outputToTerminal = new Subject()
                outputToSession = new Subject()
                close () {}
            },
        },
        'tabby-ssh': {
            SSHProfile: class {},
            SSHTabComponent: class {},
            PasswordStorageService: class {},
        },
    })
    let resolvePw
    let loadCalls = 0
    const mw = new AutoSudoPasswordMiddleware(
        { options: { user: 'alice' } },
        { loadPassword: () => { loadCalls++; return new Promise(r => { resolvePw = r }) } },
    )
    const sent = []
    mw.outputToSession.subscribe(b => sent.push(b.toString()))
    // Spoofed prompt without a recent user-typed sudo command must NOT load password
    mw.feedFromSession(Buffer.from('[sudo] password for alice: '))
    assert.equal(loadCalls, 0)

    // User types sudo, then starts typing manually before keychain finishes resolving
    mw.feedFromTerminal(Buffer.from('sudo ls\r'))
    mw.feedFromSession(Buffer.from('[sudo] password for alice: '))
    assert.equal(loadCalls, 1)
    mw.feedFromTerminal(Buffer.from('m'))
    resolvePw('secret123')
    await new Promise(r => setImmediate(r))
    // Pressing Enter must NOT inject saved password
    mw.feedFromTerminal(Buffer.from('\r'))
    assert.deepEqual(sent, ['sudo ls\r', 'm', '\r'])

    // Armed prompt must survive terminal focus report ESC[I and paste on Enter
    sent.length = 0
    mw.feedFromTerminal(Buffer.from('sudo id\r'))
    mw.feedFromSession(Buffer.from('[sudo] password for alice: '))
    resolvePw('secret123')
    await new Promise(r => setImmediate(r))
    mw.feedFromTerminal(Buffer.from('\x1b[I'))
    mw.feedFromTerminal(Buffer.from('\r'))
    assert.deepEqual(sent, ['sudo id\r', '\x1b[I', 'secret123\n'])
    mw.close()
})

test('LoginScriptProcessor executes trailing unconditional scripts and decodes split UTF-8', async () => {
    const { Subject } = await import('rxjs')
    const { LoginScriptProcessor } = loadModule('../tabby-terminal/src/middleware/loginScriptProcessing.ts', {
        'string_decoder': await import('node:string_decoder'),
        'clone-deep': { default: x => structuredClone(x) },
        'tabby-core': {},
        '../api/middleware': {
            SessionMiddleware: class {
                outputToSession = new Subject()
                feedFromSession () {}
            },
        },
    })
    const proc = new LoginScriptProcessor({ info: () => {}, warn: () => {}, debug: () => {} }, {
        scripts: [
            { expect: '密码:', send: 'pw1' },
            { expect: '', send: 'export LANG=C' },
        ],
    })
    const sent = []
    proc.outputToSession.subscribe(b => sent.push(b.toString()))
    const promptBytes = Buffer.from('密码:', 'utf8')
    // Split mid-UTF-8 character
    proc.feedFromSession(promptBytes.subarray(0, 2))
    proc.feedFromSession(promptBytes.subarray(2))
    assert.deepEqual(sent, ['pw1\n', 'export LANG=C\n'])
})

test('VaultService.keyMatches ignores display description while rejecting empty and partial keys', async () => {
    const { AsyncSubject, Subject } = await import('rxjs')
    const { VaultService } = loadModule('../tabby-core/src/services/vault.service.ts', {
        crypto: await import('node:crypto'),
        util: await import('node:util'),
        '@angular/core': { Injectable: () => () => {}, NgZone: class {} },
        '@ng-bootstrap/ng-bootstrap': { NgbModal: class {} },
        '@ngx-translate/core': { TranslateService: class {} },
        rxjs: { AsyncSubject, Subject },
        '../utils': { wrapPromise: (_z, p) => p, serializeFunction: fn => fn },
        '../components/unlockVaultModal.component': { UnlockVaultModalComponent: class {} },
        './notifications.service': { NotificationsService: class {} },
        './selector.service': { SelectorService: class {} },
        '../api/fileProvider': { FileProvider: class {} },
        '../api/platform': { PlatformService: class {} },
    })
    const svc = Object.create(VaultService.prototype)
    const fileSecret = { type: 'file', key: { id: 'abc', description: 'SSH key (id_ed25519)' }, value: 'x' }
    assert.equal(svc.keyMatches({ id: 'abc' }, fileSecret), true)
    assert.equal(svc.keyMatches({ id: 'abc', description: 'SSH key (id_ed25519)' }, fileSecret), true)
    assert.equal(svc.keyMatches({ id: 'other' }, fileSecret), false)
    assert.equal(svc.keyMatches({}, fileSecret), false)
    const hostSecret = { type: 'ssh:password', key: { host: 'a.example', user: 'root' }, value: 'x' }
    assert.equal(svc.keyMatches({ host: 'a.example' }, hostSecret), false)
    assert.equal(svc.keyMatches({ host: 'a.example', user: 'root' }, hostSecret), true)
})

test('nativeDrag does not abort a claimed single-session drag when source sends native-drag-end', async () => {
    const ipcMain = new EventEmitter()
    ipcMain.handle = () => {}
    const { setupNativeDrag } = loadModule('../app/lib/nativeDrag.ts', {
        electron: { ipcMain, screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }) } },
    })
    setupNativeDrag()
    const committed = []
    const source = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        send: (ch, id) => committed.push([ch, id]),
    })
    const receiver = Object.assign(new EventEmitter(), { isDestroyed: () => false })

    ipcMain.emit('app:native-drag-start', { sender: source }, 'd1', { type: 'app:local-tab' })
    const claimEv = { sender: receiver, returnValue: undefined }
    ipcMain.emit('app:native-drag-claim', claimEv, 'd1')
    assert.equal(claimEv.returnValue, true)

    // Source timeout/end arrives while receiver is still finishing attach
    ipcMain.emit('app:native-drag-end', { sender: source }, 'd1')

    const acceptEv = { sender: receiver, returnValue: undefined }
    ipcMain.emit('app:native-drag-accepted', acceptEv, 'd1')
    assert.equal(acceptEv.returnValue, true)
    assert.deepEqual(committed, [['window:native-drag-committed', 'd1']])
})

test('sanitizeZModemFileName strips traversal, UNC prefixes, drive letters, and ANSI escapes', async () => {
    const { Subject } = await import('rxjs')
    const { sanitizeZModemFileName } = loadModule('../tabby-terminal/src/features/zmodem.ts', {
        'ansi-colors': { default: {} },
        'zmodem.js': { default: {} },
        rxjs: { Subject, filter: () => x => x },
        '@angular/core': { Injectable: () => () => {}, inject: () => ({}) },
        'tabby-core': { LogService: class {}, NotificationsService: class {}, PlatformService: class {}, TranslateService: class {} },
        '../api/decorator': { TerminalDecorator: class {} },
        '../api/baseTerminalTab.component': { BaseTerminalTabComponent: class {} },
        '../api/middleware': { SessionMiddleware: class {} },
        '../session': { BaseSession: class {} },
    })
    assert.equal(sanitizeZModemFileName('\\\\attacker\\share\\secret.txt'), 'secret.txt')
    assert.equal(sanitizeZModemFileName('../../etc/passwd'), 'passwd')
    assert.equal(sanitizeZModemFileName('C:notes.txt'), 'notes.txt')
    assert.equal(sanitizeZModemFileName('\x1b[31mreport\x1b[0m.pdf'), 'report.pdf')
    assert.equal(sanitizeZModemFileName('..'), 'download')
    assert.equal(sanitizeZModemFileName(''), 'download')
})

test('OSCProcessor rejects UNC CurrentDir and non-path window titles while preserving ~', async () => {
    const { Subject } = await import('rxjs')
    const { OSCProcessor } = loadModule('../tabby-terminal/src/middleware/oscProcessing.ts', {
        rxjs: { Subject },
        '../api/middleware': {
            SessionMiddleware: class {
                feedFromSession () {}
                close () {}
            },
        },
    })
    const proc = new OSCProcessor()
    const cwds = []
    const titleCwds = []
    proc.cwdReported$.subscribe(c => cwds.push(c))
    proc.titleCWDReported$.subscribe(c => titleCwds.push(c))

    proc.feedFromSession(Buffer.from('\x1b]1337;CurrentDir=\\\\attacker\\share\x07'))
    proc.feedFromSession(Buffer.from('\x1b]1337;CurrentDir=//attacker/share\x07'))
    proc.feedFromSession(Buffer.from('\x1b]1337;CurrentDir=~/projects\x07'))
    proc.feedFromSession(Buffer.from('\x1b]0;alice@dev: vim main.ts\x07'))
    proc.feedFromSession(Buffer.from('\x1b]0;alice@dev: /home/alice/src\x07'))
    proc.feedFromSession(Buffer.from('\x1b]0;alice@dev: \\\\attacker\\share\x07'))

    assert.deepEqual(cwds, ['~/projects'])
    assert.deepEqual(titleCwds, ['/home/alice/src'])
    proc.close()
})

test('hostedConnection kill ignores source kill when another window still holds a claim', () => {
    const ipcMain = new EventEmitter()
    const { registerHostedConnectionEndpoints } = loadModule('../app/lib/hostedConnection.ts', {
        electron: { ipcMain },
        './hostedConnectionCore': {
            GRACE_PERIOD_MS: 10000,
            HostedConnection,
            dropWindowClaims,
            destroyAllConnections,
        },
    })
    let killed = 0
    class DummyConn extends HostedConnection {
        protocol = 'dummy'
        doWrite () {}
        doDestroy () { killed++ }
    }
    const conn = new DummyConn('c1', { sendToWebContents () {} }, 1)
    const connections = { c1: conn }
    registerHostedConnectionEndpoints('dummy', connections)

    // Target window 2 attaches while source window 1 is still attached
    const attachEv = { sender: { id: 2 }, returnValue: undefined }
    ipcMain.emit('dummy:attach', attachEv, 'c1')
    assert.equal(attachEv.returnValue, true)

    // Source window 1 sends kill — must NOT kill while window 2 holds a claim
    ipcMain.emit('dummy:kill', { sender: { id: 1 } }, 'c1')
    assert.equal(killed, 0)
    assert.equal(conn.closed, false)

    // Foreign window 99 sends kill — must be ignored
    ipcMain.emit('dummy:kill', { sender: { id: 99 } }, 'c1')
    assert.equal(killed, 0)

    // Last owning window 2 sends kill — now destroys AND stays in attachers
    // so it still receives resulting exit/close confirmation events.
    ipcMain.emit('dummy:kill', { sender: { id: 2 } }, 'c1')
    assert.equal(killed, 1)
    assert.equal(conn.closed, true)
    assert.equal(conn.attachers.has(2), true)
})

test('SSHSession.destroy rejects pending start() and removes IPC listeners immediately', async () => {
    const { Subject } = await import('rxjs')
    const ipcRenderer = new EventEmitter()
    ipcRenderer.sendSync = () => 'ssh-conn-1'
    const sent = []
    ipcRenderer.send = (ch, ...args) => sent.push([ch, ...args])
    const { SSHSession } = loadModule('../tabby-ssh/src/session/ssh.ts', {
        electron: { ipcRenderer },
        '@angular/core': { Injector: class {} },
        'tabby-core': { ConfigService: class {}, TranslateService: class {} },
        rxjs: { Subject },
        '../api': {},
        '../services/sshCallbackBridge.service': { SSHCallbackBridgeService: class {} },
        './forwards': { ForwardedPort: class {} },
        './sftp': { SFTPSession: class {} },
    })
    const bridge = { registerSession () {}, unregisterSession () {} }
    const injector = {
        get (tok) {
            if (tok.name === 'ConfigService') { return { store: { ssh: { agentType: 'auto', agentPath: '', x11Display: '' } } } }
            if (tok.name === 'SSHCallbackBridgeService') { return bridge }
            return { instant: s => s }
        },
    }
    const profile = { options: { host: 'example.com', port: 22, user: 'alice', privateKeys: [], forwardedPorts: [] } }
    const session = new SSHSession(injector, profile)
    const starting = session.start()
    assert.equal(ipcRenderer.listenerCount('ssh:ssh-conn-1:opened'), 1)
    assert.equal(ipcRenderer.listenerCount('ssh:ssh-conn-1:connect-failed'), 1)
    await session.destroy()
    await assert.rejects(starting, /SSH session closed/)
    assert.equal(ipcRenderer.listenerCount('ssh:ssh-conn-1:opened'), 0)
    assert.equal(ipcRenderer.listenerCount('ssh:ssh-conn-1:connect-failed'), 0)
    assert.equal(ipcRenderer.listenerCount('ssh:ssh-conn-1:destroyed'), 0)
    assert.deepEqual(sent, [['ssh:kill', 'ssh-conn-1']])
})

test('PTYHostRuntime handles spawn, paused transfer drain order, kill, and spawn errors', async () => {
    const { DataQueue } = loadModule('../app/lib/dataQueue.ts', {})
    const { observePTYPid } = loadModule('../app/lib/ptyPid.ts', {})
    const { UTF8Splitter } = loadModule('../tabby-core/src/utfSplitter.ts', {})
    const { PTYHostRuntime } = loadModule('../app/lib/ptyHostRuntime.ts', {
        './dataQueue': { DataQueue },
        './ptyPid': { observePTYPid },
        '../../tabby-core/src/utfSplitter': { UTF8Splitter },
    })

    const emitted = []
    const spawned = []
    const runtime = new PTYHostRuntime(
        msg => emitted.push(msg),
        (file, args) => {
            if (file === 'fail-shell') {
                throw new Error('ENOENT')
            }
            const pty = Object.assign(new EventEmitter(), {
                pid: 4321,
                _writable: true,
                writes: [],
                resizes: [],
                kills: [],
                paused: 0,
                resumed: 0,
                onData (cb) { this._onData = cb },
                onExit (cb) { this._onExit = cb },
                write (d) { this.writes.push(Buffer.from(d).toString('utf8')) },
                resize (c, r) { this.resizes.push([c, r]) },
                pause () { this.paused++ },
                resume () { this.resumed++ },
                kill (sig) { this.kills.push(sig ?? 'default') },
            })
            spawned.push({ file, args, pty })
            return pty
        },
    )

    runtime.handleCommand({ t: 'spawn', id: 'p-err', args: ['fail-shell', [], {}] })
    assert.deepEqual(emitted.shift(), { t: 'error', id: 'p-err', message: 'ENOENT' })

    runtime.handleCommand({ t: 'spawn', id: 'p-1', args: ['/bin/bash', [], { cols: 80, rows: 24 }] })
    assert.equal(spawned.length, 1)
    assert.deepEqual(emitted.shift(), { t: 'spawned', id: 'p-1', pid: 4321 })

    const mockPty = spawned[0].pty
    runtime.handleCommand({ t: 'write', id: 'p-1', data: Buffer.from('sudo id\n') })
    // Redundant resize matching initial spawn dimensions must be skipped.
    runtime.handleCommand({ t: 'resize', id: 'p-1', cols: 80, rows: 24 })
    runtime.handleCommand({ t: 'resize', id: 'p-1', cols: 120, rows: 40 })
    // Duplicate resize to the same dimensions must also be skipped.
    runtime.handleCommand({ t: 'resize', id: 'p-1', cols: 120, rows: 40 })
    // Distinct dimensions (e.g. nudgeSessionRepaint rows-1 -> rows) must pass through.
    runtime.handleCommand({ t: 'resize', id: 'p-1', cols: 120, rows: 39 })
    runtime.handleCommand({ t: 'resize', id: 'p-1', cols: 120, rows: 40 })
    assert.deepEqual(mockPty.writes, ['sudo id\n'])
    assert.deepEqual(mockPty.resizes, [[120, 40], [120, 39], [120, 40]])

    // Pause delivery during cross-window transfer, emit data + close, and
    // verify reset-in-flight flushes buffered data BEFORE close.
    runtime.handleCommand({ t: 'pause-delivery', id: 'p-1', paused: true })
    mockPty._onData('tail-output')
    mockPty.emit('close')
    assert.equal(emitted.length, 0)

    runtime.handleCommand({ t: 'reset-in-flight', id: 'p-1' })
    const eventNames = emitted.map(m => m.event)
    assert.deepEqual(eventNames, ['data', 'close'])
    assert.equal(Buffer.from(emitted[0].args[0]).toString('utf8'), 'tail-output')

    // destroyAll kills remaining active sessions.
    runtime.handleCommand({ t: 'spawn', id: 'p-2', args: ['/bin/sh', [], {}] })
    runtime.destroyAll()
    assert.deepEqual(spawned[1].pty.kills, ['default'])
})

test('PTYManager uses InProcessPTYHost on Linux/POSIX (default & legacy shared) and utilityProcess on Windows', async () => {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    const setPlatform = value => Object.defineProperty(process, 'platform', { value, configurable: true })

    try {
        // 1. Linux with legacy 'shared' config -> must use InProcessPTYHost, NOT utilityProcess.fork
        setPlatform('linux')
        const ipcMain = new EventEmitter()
        ipcMain.handle = () => {}
        let forkCalls = 0
        const utilityProcess = {
            fork () {
                forkCalls++
                return Object.assign(new EventEmitter(), { postMessage () {}, kill () { return true } })
            },
        }
        const commands = []
        let destroyedAll = 0
        class FakeRuntime {
            constructor (send) { this.send = send }
            handleCommand (cmd) {
                commands.push(cmd)
                if (cmd.t === 'spawn') {
                    this.send({ t: 'spawned', id: cmd.id, pid: 9001 })
                    this.send({ t: 'event', id: cmd.id, event: 'data', args: [Buffer.from('ok')] })
                }
            }
            destroyAll () { destroyedAll++ }
        }
        const hostedConnection = loadModule('../app/lib/hostedConnection.ts', {
            electron: { ipcMain },
            './hostedConnectionCore': hostedConnectionCore,
        })
        const { PTYManager } = loadModule('../app/lib/pty.ts', {
            electron: { ipcMain, utilityProcess },
            uuid: { v4: () => 'linux-pty-1' },
            './hostedConnection': hostedConnection,
            './consoleListBridge': { runConsoleListProbe: async () => [] },
            './ptyHostRuntime': { PTYHostRuntime: FakeRuntime },
        })
        const host = Object.assign(new MockHost(), {
            configStore: { terminal: { ptyHostMode: 'shared' } },
        })
        const manager = new PTYManager()
        manager.init(host)

        const spawnEv = { sender: { id: 3 }, returnValue: null }
        ipcMain.emit('pty:spawn', spawnEv, '/bin/bash', [], {})
        assert.equal(spawnEv.returnValue, 'linux-pty-1')
        assert.equal(forkCalls, 0)
        // Spawn is deferred asynchronously so sendSync returns before spawn executes,
        // while subsequent write/resize stay strictly FIFO behind spawn.
        assert.equal(commands.length, 0)
        ipcMain.emit('pty:write', { sender: { id: 3 } }, 'linux-pty-1', Buffer.from('ls\n'))
        ipcMain.emit('pty:resize', { sender: { id: 3 } }, 'linux-pty-1', 80, 24)
        await wait(20)
        assert.deepEqual(commands.map(c => c.t), ['spawn', 'write', 'resize'])
        assert.equal(host.sent.some(x => x.event === 'pty:linux-pty-1:data'), true)

        manager.destroyAll()
        assert.equal(destroyedAll, 1)

        // 2. Windows with 'in-process' config -> must still use utilityProcess.fork (ConPTY isolation)
        setPlatform('win32')
        const ipcMainWin = new EventEmitter()
        ipcMainWin.handle = () => {}
        let winForkCalls = 0
        const winUtilityProcess = {
            fork () {
                winForkCalls++
                return Object.assign(new EventEmitter(), { postMessage () {}, kill () { return true } })
            },
        }
        const hostedConnectionWin = loadModule('../app/lib/hostedConnection.ts', {
            electron: { ipcMain: ipcMainWin },
            './hostedConnectionCore': hostedConnectionCore,
        })
        const { PTYManager: WinPTYManager } = loadModule('../app/lib/pty.ts', {
            electron: { ipcMain: ipcMainWin, utilityProcess: winUtilityProcess },
            uuid: { v4: () => 'win-pty-1' },
            './hostedConnection': hostedConnectionWin,
            './consoleListBridge': { runConsoleListProbe: async () => [] },
            './ptyHostRuntime': { PTYHostRuntime: FakeRuntime },
        })
        const winHost = Object.assign(new MockHost(), {
            configStore: { terminal: { ptyHostMode: 'in-process' } },
        })
        const winManager = new WinPTYManager()
        winManager.init(winHost)
        const winSpawnEv = { sender: { id: 4 }, returnValue: null }
        ipcMainWin.emit('pty:spawn', winSpawnEv, 'cmd.exe', [], {})
        assert.equal(winSpawnEv.returnValue, 'win-pty-1')
        assert.equal(winForkCalls, 1)
        winManager.destroyAll()
    } finally {
        Object.defineProperty(process, 'platform', origPlatform)
    }
})

test('SSHShellSession.resize skips duplicate dimensions and forwards changed sizes', async () => {
    const { Subject } = await import('rxjs')
    const ipcRenderer = new EventEmitter()
    const sent = []
    ipcRenderer.send = (ch, ...args) => sent.push([ch, ...args])
    ipcRenderer.sendSync = () => true
    ipcRenderer.invoke = async () => 'ch-1'
    ipcRenderer.off = ipcRenderer.removeListener.bind(ipcRenderer)

    class StubBaseSession {
        constructor (logger) {
            this.logger = logger
            this.open = false
            this.middleware = []
            this.destroyed = new Subject()
        }
        setLoginScriptsOptions () {}
        emitOutput () {}
        deferAck (fn) { fn() }
        releaseRendererState () {}
        async destroy () {}
    }

    const { SSHShellSession } = loadModule('../tabby-ssh/src/session/shell.ts', {
        electron: { ipcRenderer },
        '@angular/core': { Injector: class {} },
        'tabby-core': { LogService: class {} },
        'tabby-terminal': {
            BaseSession: StubBaseSession,
            UTF8SplitterMiddleware: class {},
            InputProcessor: class {},
            LoginScriptsSettings: {},
        },
        rxjs: { Subject },
        'strip-ansi': s => s,
        './ssh': { SSHSession: class {} },
        '../api': {},
        '../middleware/loginScripts': { LoginScriptsProcessor: class {} },
    })

    const injector = { get: () => ({ create: () => ({ debug () {}, info () {}, warn () {} }) }) }
    const ssh = {
        getID () { return 'conn-1' },
        async openShellChannel () { return 'ch-1' },
        willDestroy$: new Subject(),
        ref () {},
        unref () {},
        releaseForTransfer () {},
    }
    const profile = { options: { host: 'example.com', port: 22, user: 'alice' } }
    const session = new SSHShellSession(injector, ssh, profile)

    // Before channel is wired, resize must be a no-op without poisoning lastSentSize.
    session.resize(100, 30)
    assert.equal(sent.length, 0)

    await session.start()
    sent.length = 0

    session.resize(100, 30)
    session.resize(100, 30)
    session.resize(120, 30)
    session.resize(120, 30)
    session.resize(120, 29)
    session.resize(120, 30)

    assert.deepEqual(
        sent.filter(([ch]) => ch === 'ssh:ch-resize'),
        [
            ['ssh:ch-resize', 'conn-1', 'ch-1', 100, 30],
            ['ssh:ch-resize', 'conn-1', 'ch-1', 120, 30],
            ['ssh:ch-resize', 'conn-1', 'ch-1', 120, 29],
            ['ssh:ch-resize', 'conn-1', 'ch-1', 120, 30],
        ],
    )
    await session.destroy()
})
