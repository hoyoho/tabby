import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { Subject } from 'rxjs'
import { loadModule } from './loadModule.mjs'

const terminal = loadModule('../tabby-terminal/src/session.ts', {
    './middleware/loginScriptProcessing': {},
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
            close () {}
        },
    },
})
const { Session } = loadModule('../tabby-local/src/session.ts', {
    'tabby-terminal': terminal,
    'tabby-core': { Platform: { Windows: 'win32' }, HostAppService: 'host', LogService: 'log' },
    '@angular/core': { NgZone: 'zone' },
    './api': { PTYInterface: 'pty' },
    './environment': {},
    'mz/fs': {},
})

async function startSession (t, { platform = 'win32', pauseAfterExit = false } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const pty = new EventEmitter()
    pty.subscribe = pty.on
    pty.unsubscribeAll = () => pty.removeAllListeners()
    pty.write = t.mock.fn()
    pty.kill = t.mock.fn()
    const services = {
        host: { platform },
        log: { create: () => ({ info () {} }) },
        zone: { runOutsideAngular () {} },
        pty: { restore: async () => pty },
    }
    const session = new Session({ get: token => services[token] })
    session.emitOutput = t.mock.fn()
    await session.start({ restoreFromPTYID: 'test', pauseAfterExit })
    return { session, pty }
}

test('a Windows exit without close immediately releases the session without writing or killing', async t => {
    const { session, pty } = await startSession(t)
    pty.emit('exit', 0)
    assert.equal(session.open, false)
    assert.equal(pty.listenerCount('exit'), 0)
    assert.equal(pty.write.mock.callCount(), 0)
    assert.equal(pty.kill.mock.callCount(), 0)
})

test('closing a Windows session waits for either event and skips the forced kill', async t => {
    const { session, pty } = await startSession(t)
    const closing = session.destroy()
    assert.equal(pty.listenerCount('exit'), 1)
    assert.equal(pty.listenerCount('close'), 1)
    pty.emit('exit', 0)
    pty.emit('close')
    await closing
    assert.equal(pty.kill.mock.callCount(), 0)
    assert.equal(pty.listenerCount('close'), 0)
})

test('a Windows shell that ignores graceful shutdown is killed exactly once after 2s', async t => {
    const { session, pty } = await startSession(t)
    const closing = session.destroy()
    assert.deepEqual(pty.write.mock.calls.map(c => c.arguments[0].toString()), ['\x03', '\r\nexit\r\n'])
    t.mock.timers.tick(1999)
    assert.equal(pty.kill.mock.callCount(), 0)
    t.mock.timers.tick(1)
    await closing
    assert.equal(pty.kill.mock.callCount(), 1)
})

test('pauseAfterExit prompts once on Windows and closes on the next key', async t => {
    const { session, pty } = await startSession(t, { pauseAfterExit: true })
    pty.emit('exit', 0)
    assert.equal(session.emitOutput.mock.callCount(), 1)
    pty.emit('close')
    assert.equal(session.emitOutput.mock.callCount(), 1)
    assert.equal(session.open, true)
    session.write(Buffer.from('x'))
    assert.equal(session.open, false)
    assert.equal(pty.write.mock.callCount(), 0)
    assert.equal(pty.kill.mock.callCount(), 0)
})

test('pauseAfterExit still waits for POSIX output to close', async t => {
    const { session, pty } = await startSession(t, { platform: 'linux', pauseAfterExit: true })
    pty.emit('exit', 0)
    assert.equal(session.emitOutput.mock.callCount(), 0)
    pty.emit('close')
    assert.equal(session.emitOutput.mock.callCount(), 1)
})

test('a window transfer detaches without interrupting the running shell', async t => {
    const { session, pty } = await startSession(t)
    session.keepPTYAlive = true
    await session.destroy()
    assert.equal(pty.listenerCount('exit'), 0)
    assert.equal(pty.write.mock.callCount(), 0)
    assert.equal(pty.kill.mock.callCount(), 0)
})

test('destroying a session while restore is awaiting detaches or kills immediately', async t => {
    for (const keepPTYAlive of [true, false]) {
        const pty = new EventEmitter()
        pty.subscribe = pty.on
        pty.unsubscribeAll = t.mock.fn(() => pty.removeAllListeners())
        pty.kill = t.mock.fn()
        let finishRestore
        const services = {
            host: { platform: 'win32' },
            log: { create: () => ({ info () {} }) },
            zone: { runOutsideAngular () {} },
            pty: { restore: () => new Promise(resolve => { finishRestore = resolve }) },
        }
        const session = new Session({ get: token => services[token] })
        const starting = session.start({ restoreFromPTYID: 'pending' })
        session.keepPTYAlive = keepPTYAlive
        await session.destroy()
        finishRestore(pty)
        await starting
        assert.equal(pty.unsubscribeAll.mock.callCount(), 1)
        assert.equal(pty.kill.mock.callCount(), keepPTYAlive ? 0 : 1)
        assert.equal(pty.listenerCount('data'), 0)
        assert.equal(pty.listenerCount('exit'), 0)
        assert.equal(pty.listenerCount('close'), 0)
    }
})

test('closing a live POSIX session resolves immediately on exit after SIGTERM without waiting 500ms', async t => {
    const { session, pty } = await startSession(t, { platform: 'linux' })
    const closing = session.destroy()
    assert.equal(pty.kill.mock.callCount(), 1)
    assert.equal(pty.kill.mock.calls[0].arguments[0], 'SIGTERM')
    // PTY listeners must still be registered so 'exit' wakes gracefullyKillProcess()
    assert.equal(pty.listenerCount('exit'), 1)
    pty.emit('exit', 0)
    await closing
    assert.equal(pty.kill.mock.callCount(), 1)
    assert.equal(pty.listenerCount('exit'), 0)
})
