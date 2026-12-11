import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { observePTYPid } from '../app/lib/ptyPid.ts'

test('observePTYPid reports POSIX synchronous pid immediately and only once', () => {
    const reported = []
    const reporter = observePTYPid({ pid: 4321 }, pid => reported.push(pid))

    assert.deepEqual(reported, [4321])
    reporter.tryReport()
    reporter.finalize()
    assert.deepEqual(reported, [4321])
})

test('observePTYPid waits for Windows ready_datapipe when initial pid is 0', () => {
    const reported = []
    const socket = new EventEmitter()
    const pty = {
        pid: 0,
        _socket: socket,
        _agent: { innerPid: 0 },
    }

    const reporter = observePTYPid(pty, pid => reported.push(pid))
    assert.deepEqual(reported, [])

    pty.pid = 23988
    pty._agent.innerPid = 23988
    socket.emit('ready_datapipe')

    assert.deepEqual(reported, [23988])
    reporter.tryReport()
    reporter.finalize()
    assert.deepEqual(reported, [23988])
})

test('observePTYPid falls back to _agent.innerPid on ready_datapipe', () => {
    const reported = []
    const socket = new EventEmitter()
    const pty = {
        pid: 0,
        _socket: socket,
        _agent: { innerPid: 0 },
    }

    observePTYPid(pty, pid => reported.push(pid))
    pty._agent.innerPid = 9876
    socket.emit('ready_datapipe')

    assert.deepEqual(reported, [9876])
})

test('observePTYPid falls back to tryReport on first data when _socket is absent', () => {
    const reported = []
    const pty = { pid: 0 }

    const reporter = observePTYPid(pty, pid => reported.push(pid))
    assert.deepEqual(reported, [])

    pty.pid = 5555
    reporter.tryReport()
    reporter.tryReport()

    assert.deepEqual(reported, [5555])
})

test('observePTYPid settles to 0 on early finalize and ignores later events', () => {
    const reported = []
    const socket = new EventEmitter()
    const pty = {
        pid: 0,
        _socket: socket,
    }

    const reporter = observePTYPid(pty, pid => reported.push(pid))
    assert.deepEqual(reported, [])

    reporter.finalize()
    assert.deepEqual(reported, [0])

    pty.pid = 7777
    socket.emit('ready_datapipe')
    reporter.tryReport()
    reporter.finalize()
    assert.deepEqual(reported, [0])
})
