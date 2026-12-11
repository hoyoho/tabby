import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
    HostedConnection,
    dropWindowClaims,
    destroyAllConnections,
} from '../app/lib/hostedConnectionCore.ts'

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
