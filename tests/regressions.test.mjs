import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Subject } from 'rxjs'
import { loadModule } from './loadModule.mjs'
import { DataQueue } from '../app/lib/dataQueue.ts'

test('DataQueue.flush stops immediately if onData calls stop() and does not call resume()', () => {
    let resumes = 0
    const received = []
    const queue = new DataQueue(chunk => {
        received.push(chunk.toString())
        queue.stop()
    }, {
        maxChunk: 4,
        maxInFlight: 2,
        pause: () => {},
        resume: () => { resumes++ },
    })

    // First 4-byte chunk emits immediately and pauses via maxInFlight (2);
    // wait — use a clean queue where stop() is triggered inside flush().
    let stopOnFlush = false
    let flushResumes = 0
    const flushReceived = []
    const q2 = new DataQueue(chunk => {
        flushReceived.push(chunk.toString())
        if (stopOnFlush) {
            q2.stop()
        }
    }, {
        maxChunk: 4,
        maxInFlight: 2,
        pause: () => {},
        resume: () => { flushResumes++ },
    })
    q2.push(Buffer.from('abcdefghijkl'))
    assert.deepEqual(flushReceived, ['abcd'])
    stopOnFlush = true
    q2.flush()
    assert.deepEqual(flushReceived, ['abcd', 'efgh'])
    assert.equal(flushResumes, 0)
    // Suppress unused variable from first check
    assert.deepEqual(received, [])
    assert.equal(resumes, 0)
})

test('BaseSession.restoreInitialDataBuffer emits immediately when buffer was already released', () => {
    const { BaseSession } = loadModule('../tabby-terminal/src/session.ts', {
        rxjs: { Subject },
        'tabby-core': { LogService: class { create () { return { debug () {}, info () {}, warn () {}, error () {} } } } },
        './api/middleware': { SessionMiddlewareStack: class { outputToTerminal$ = new Subject(); outputToSession$ = new Subject(); push () {}; feedFromSession (d) { this.outputToTerminal$.next(d) }; close () {} } },
        './middleware/loginScriptProcessing': { LoginScriptProcessor: class {} },
        './middleware/oscProcessing': { OSCProcessor: class { cwdReported$ = new Subject(); titleCWDReported$ = new Subject(); close () {} } },
    })
    class TestSession extends BaseSession {
        start () {}
        resize () {}
        write () {}
        kill () {}
        async gracefullyKillProcess () {}
        supportsWorkingDirectory () { return false }
        async getWorkingDirectory () { return null }
        restore (buf) { this.restoreInitialDataBuffer(buf) }
    }
    const session = new TestSession({ get () { return { create: () => ({ debug () {}, info () {}, warn () {}, error () {} }) } } })
    const chunks = []
    session.output$.subscribe(s => chunks.push(s))
    session.releaseInitialDataBuffer()
    session.restore(Buffer.from('recovered-tail'))
    assert.deepEqual(chunks, ['', 'recovered-tail'])
})

test('OSCProcessor accepts OSC 52 payloads larger than 64 KiB and rejects ~foo bare titles', () => {
    const { OSCProcessor } = loadModule('../tabby-terminal/src/middleware/oscProcessing.ts', {
        rxjs: { Subject },
        '../api/middleware': { SessionMiddleware: class { feedFromSession () {}; close () {} } },
    })
    const osc = new OSCProcessor()
    const copied = []
    const cwds = []
    osc.copyRequested$.subscribe(s => copied.push(s))
    osc.titleCWDReported$.subscribe(s => cwds.push(s))

    const largeText = 'A'.repeat(90 * 1024)
    const b64 = Buffer.from(largeText).toString('base64')
    // Split across two chunks larger than 64 KiB total
    const frame = `\x1b]52;c;${b64}\x07`
    osc.feedFromSession(Buffer.from(frame.slice(0, 70 * 1024)))
    osc.feedFromSession(Buffer.from(frame.slice(70 * 1024)))
    assert.equal(copied.length, 1)
    assert.equal(copied[0], largeText)

    osc.feedFromSession(Buffer.from('\x1b]0;~editor\x07\x1b]0;~/work\x07\x1b]0;~\x07'))
    assert.deepEqual(cwds, ['~/work', '~'])
})

test('SFTPSession.upload refuses to overwrite an existing remote directory and uses 0o644 for new files', async () => {
    const { SFTPSession } = loadModule('../tabby-ssh/src/session/sftp.ts', {
        electron: { ipcRenderer: { invoke: async () => undefined } },
        rxjs: { Subject },
        'tabby-core': { FileUpload: class {}, FileDownload: class {}, Logger: class {} },
    })
    const ops = []
    const fakeSSH = { getID: () => 'conn-1', sftpClosed$: new Subject() }
    const session = new SFTPSession(fakeSSH, 'sftp-1')
    session.stat = async p => (p === '/remote/dir' ? { isDirectory: true, mode: 0o40755 } : Promise.reject(new Error('ENOENT')))
    session.open = async (p, _m) => {
        ops.push(['open', p])
        return {
            write: async () => {},
            close: async () => { ops.push(['close', p]) },
        }
    }
    session.chmod = async (p, mode) => { ops.push(['chmod', p, mode]) }
    session.rename = async (a, b) => { ops.push(['rename', a, b]) }
    session.unlink = async p => { ops.push(['unlink', p]) }

    const makeTransfer = (mode = 0) => {
        let done = false
        return {
            isCancelled: () => false,
            getMode: () => mode,
            read: async () => {
                if (done) { return Buffer.alloc(0) }
                done = true
                return Buffer.from('hello')
            },
            setStatus () {},
            cancel () {},
            setCompleted () {},
            close () {},
        }
    }

    // Overwriting a directory must fail cleanly without touching rename()
    await assert.rejects(() => session.upload('/remote/dir', makeTransfer()), /Cannot overwrite directory/)
    assert.equal(ops.length, 0)

    // New file upload chmods temp to 0o600 before write and 0o644 after close
    await session.upload('/remote/new.txt', makeTransfer(0))
    const chmodModes = ops.filter(x => x[0] === 'chmod').map(x => x[2])
    assert.deepEqual(chmodModes, [0o600, 0o644])
})

test('AutoSudoPasswordMiddleware recognizes bracketed paste, prefixed sudo, and rejects SGR 08 conceal', async () => {
    const ansi = { black: { bgBlackBright: s => s }, gray: s => s, stripColor: s => s }
    const { AutoSudoPasswordMiddleware } = loadModule('../tabby-auto-sudo-password/src/decorator.ts', {
        'ansi-colors': { default: ansi, ...ansi },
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

    const sent = []
    const mw = new AutoSudoPasswordMiddleware(
        { options: { user: 'alice' } },
        { loadPassword: async () => 'secret-pw' },
    )
    mw.outputToSession.subscribe(b => sent.push(b.toString('utf8')))

    // Bracketed-pasted `FOO=1 sudo apt update` + Enter
    mw.feedFromTerminal(Buffer.from('\x1b[200~FOO=1 sudo apt update\x1b[201~\r'))
    // Legitimate prompt preceded by zsh RPROMPT clear (`\x1b[K`) on earlier line
    mw.feedFromSession(Buffer.from('ok\x1b[K\r\n[sudo] password for alice: '))
    await new Promise(r => setImmediate(r))
    mw.feedFromTerminal(Buffer.from('\r'))
    assert.equal(sent.includes('secret-pw\n'), true)

    // Leading-zero conceal `\x1b[08m` must still be rejected
    sent.length = 0
    mw.feedFromTerminal(Buffer.from('sudo id\r'))
    mw.feedFromSession(Buffer.from('\x1b[08m[sudo] password for alice: '))
    await new Promise(r => setImmediate(r))
    mw.feedFromTerminal(Buffer.from('\r'))
    assert.equal(sent.includes('secret-pw\n'), false)
    mw.close()
})

test('isDangerousLocalEditExtension allows POSIX scripts while blocking OS launchers and Windows scripts', async () => {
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
    assert.equal(isDangerousLocalEditExtension('deploy.sh', 'linux'), false)
    assert.equal(isDangerousLocalEditExtension('app.py', 'darwin'), false)
    assert.equal(isDangerousLocalEditExtension('evil.command', 'darwin'), true)
    assert.equal(isDangerousLocalEditExtension('evil.desktop', 'linux'), true)
    assert.equal(isDangerousLocalEditExtension('evil.bat', 'win32'), true)
    assert.equal(isDangerousLocalEditExtension('evil.bat ', 'win32'), true)
    assert.equal(isDangerousLocalEditExtension('evil.ps1', 'win32'), true)
})

test('parseTabbyURL ignores Object.prototype keys like toString and valueOf', async () => {
    const { parseTabbyURL } = loadModule('../app/lib/urlHandler.ts', {
        './cli': loadModule('../app/lib/cli.ts', {
            electron: { app: { getVersion: () => '1.0.0' } },
            yargs: { default: {} },
        }),
        'shell-quote': await import('shell-quote'),
    })
    const parsed = parseTabbyURL('tabby://open?directory=/tmp&toString=evil&valueOf=123')
    assert.equal(parsed.directory, '/tmp')
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'toString'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'valueOf'), false)
})

test('ConnectableTerminalTabComponent manual reconnect does not arm duplicate auto-reconnect timer', async () => {
    const { ConnectableTerminalTabComponent } = loadModule('../tabby-terminal/src/api/connectableTerminalTab.component.ts', {
        '@angular/core': { Component: () => () => {}, Injector: class {} },
        rxjs: await import('rxjs'),
        'tabby-core': {
            ProfilesService: class {},
            _: s => s,
        },
        './baseTerminalTab.component': {
            BaseTerminalTabComponent: class {
                isTerminating = false
                frontendIsReady = true
                frontend = { resetTerminalModes () {}, clear () {} }
                logger = { error () {} }
                translate = { instant: s => s }
                input$ = new Subject()
                session = null
                hasRestoredState = false
                profile = { behaviorOnSessionEnd: 'reconnect', clearServiceMessagesOnConnect: false }
                hotkeys = { hotkey$: new Subject() }
                injector = { get: () => ({ refreshConfigProxyForProfile: p => p }) }
                subscribeUntilDestroyed () {}
                write () {}
                setSession (s) { this.session = s }
                onSessionDestroyed () {}
                shouldTabBeDestroyedOnSessionClose () { return false }
                async destroy () {}
            },
        },
        './interfaces': {},
    })

    class DummyTab extends ConnectableTerminalTabComponent {
        initCount = 0
        async initializeSession () {
            this.initCount++
            this.session = {
                open: true,
                releaseInitialDataBuffer () {},
                destroy: async () => { this.onSessionDestroyed() },
            }
        }
    }

    const injector = { get: () => ({ refreshConfigProxyForProfile: p => p }) }
    const tab = new DummyTab(injector)
    tab.session = {
        open: true,
        releaseInitialDataBuffer () {},
        destroy: async () => { tab.onSessionDestroyed() },
    }
    await tab.reconnect(false)
    assert.equal(tab.initCount, 1)
    assert.equal(tab.autoReconnectTimer, null)
    // Clean up stableConnectionTimer so test exits immediately
    await tab.destroy()
})

test('HotkeysService does not duplicate wheel keystrokes in chords', async () => {
    const prevDocument = globalThis.document
    const prevWindow = globalThis.window
    globalThis.document = { addEventListener () {}, removeEventListener () {}, querySelectorAll: () => [] }
    globalThis.window = { addEventListener () {}, removeEventListener () {} }
    try {
        const { HotkeysService } = loadModule('../tabby-core/src/services/hotkeys.service.ts', {
            '@angular/core': { Injectable: () => () => {}, Inject: () => () => {}, NgZone: class {}, EventEmitter: class { emit () {} } },
            rxjs: await import('rxjs'),
            '../api/hotkeyProvider': { HotkeyProvider: class {} },
            './hotkeys.util': loadModule('../tabby-core/src/services/hotkeys.util.ts', {}),
            './config.service': { ConfigService: class {} },
            '../api/hostApp': { HostAppService: class {}, Platform: { macOS: 'macOS', Windows: 'Windows', Linux: 'Linux' } },
        })

        const svc = new HotkeysService(
            { run: fn => fn(), runOutsideAngular: fn => fn() },
            {
                ready$: { toPromise: () => new Promise(() => {}) },
                enabledServices: x => x,
                store: { hotkeys: { 'zoom-chord': [['Ctrl-K', 'Ctrl-WheelUp']], 'double-wheel': [['Ctrl-WheelUp', 'Ctrl-WheelUp']] } },
            },
            { platform: 'Linux' },
            [],
        )
        const fired = []
        svc.unfilteredHotkey$.subscribe(id => fired.push(id))

        // Single Ctrl-WheelUp must NOT trigger double-wheel chord
        svc.pushKeyEvent('wheel', { ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, deltaY: -100, timeStamp: 10 })
        assert.deepEqual(fired, [])

        // Ctrl-K followed by Ctrl-WheelUp MUST trigger zoom-chord
        svc.clearCurrentKeystrokes()
        svc.pushKeyEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, timeStamp: 20 })
        svc.pushKeyEvent('keyup', { key: 'k', code: 'KeyK', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, timeStamp: 21 })
        svc.pushKeyEvent('wheel', { ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, deltaY: -100, timeStamp: 22 })
        assert.deepEqual(fired, ['zoom-chord'])
        await new Promise(r => setTimeout(r, 0))
    } finally {
        if (prevDocument === undefined) { delete globalThis.document } else { globalThis.document = prevDocument }
        if (prevWindow === undefined) { delete globalThis.window } else { globalThis.window = prevWindow }
    }
})

test('IPCConnectionProxy provides shared ackData and drainOutput for subclasses', () => {
    const ipcRenderer = new EventEmitter()
    const sent = []
    ipcRenderer.send = (ch, ...args) => sent.push([ch, ...args])
    ipcRenderer.sendSync = () => true

    const { IPCConnectionProxy } = loadModule('../tabby-core/src/api/ipcConnectionProxy.ts', {
        electron: { ipcRenderer },
    })
    class DummyProxy extends IPCConnectionProxy {
        protocol = 'dummy'
    }
    const proxy = new DummyProxy()
    assert.equal(proxy.tryRestoreSync('id-1'), true)
    proxy.ackData(128)
    assert.deepEqual(sent, [['dummy:ack', 'id-1', 128]])
    const draining = proxy.drainOutput()
    assert.equal(sent[1][0], 'dummy:drain')
    const token = sent[1][2]
    ipcRenderer.emit('dummy:id-1:drained', {}, token)
    return draining
})
