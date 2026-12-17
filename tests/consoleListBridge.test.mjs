import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installConsoleListForkIntercept, isConptyConsoleListAgentPath, runConsoleListProbe } from '../app/lib/consoleListBridge.ts'

test('isConptyConsoleListAgentPath matches Windows/POSIX paths and URLs for the agent only', () => {
    assert.equal(isConptyConsoleListAgentPath('C:\\app\\node_modules\\node-pty\\lib\\conpty_console_list_agent'), true)
    assert.equal(isConptyConsoleListAgentPath('/opt/tabby/node_modules/node-pty/lib/conpty_console_list_agent.js'), true)
    assert.equal(isConptyConsoleListAgentPath(new URL('file:///C:/app/node_modules/node-pty/lib/conpty_console_list_agent.js')), true)
    assert.equal(isConptyConsoleListAgentPath(new URL('https://example.com/conpty_console_list_agent.js')), false)
    assert.equal(isConptyConsoleListAgentPath('/opt/tabby/other_agent.js'), false)
    assert.equal(isConptyConsoleListAgentPath(null), false)
})

test('agent file URLs are converted back to native paths, including escaped characters', () => {
    const fakeCp = { fork: () => assert.fail('unexpected fork') }
    const path = resolve('Tabby #1', 'node-pty', 'lib', 'conpty_console_list_agent.js')
    let requestedPath
    installConsoleListForkIntercept(fakeCp, agentPath => {
        requestedPath = agentPath
    })
    fakeCp.fork(pathToFileURL(path), ['4321'])
    assert.equal(requestedPath, path)
})

test('a probe that fails to start or exits without replying falls back to the shell PID', async () => {
    assert.deepEqual(await runConsoleListProbe(4321, () => { throw new Error('fork failed') }), [4321])

    const helper = new EventEmitter()
    const result = runConsoleListProbe(4321, () => helper)
    helper.emit('exit', 1)
    helper.emit('message', [9999])
    assert.deepEqual(await result, [4321])
})

test('a valid probe reply survives helper exit, including an empty process list', async () => {
    for (const pids of [[], [4321, 9001]]) {
        const helper = new EventEmitter()
        const result = runConsoleListProbe(4321, () => helper)
        helper.emit('message', pids)
        helper.emit('exit', 0)
        assert.deepEqual(await result, pids)
    }
})

test('a hung probe is stopped and falls back before node-pty times out', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const helper = new EventEmitter()
    helper.kill = t.mock.fn()
    const result = runConsoleListProbe(4321, () => helper)
    t.mock.timers.tick(4999)
    assert.equal(helper.kill.mock.callCount(), 1)
    assert.deepEqual(await result, [4321])
})

test('installConsoleListForkIntercept routes agent fork through requester and restores on uninstall', () => {
    let passthroughCalls = 0
    const fakeCp = {
        fork (modulePath, args, options) {
            passthroughCalls++
            return { modulePath, args, options }
        },
    }

    const requests = []
    const uninstall = installConsoleListForkIntercept(fakeCp, (agentPath, pid, onResult) => {
        requests.push({ agentPath, pid, onResult })
    })

    const agentPath = 'C:\\tabby\\node_modules\\node-pty\\lib\\conpty_console_list_agent'
    const child = fakeCp.fork(agentPath, ['4321'])
    assert.equal(passthroughCalls, 0)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].agentPath, agentPath)
    assert.equal(requests[0].pid, 4321)

    let received = null
    child.on('message', msg => {
        received = msg
    })
    requests[0].onResult([4321, 9001])
    assert.deepEqual(received, { consoleProcessList: [4321, 9001] })

    // Non-agent forks still pass through to the original fork
    const other = fakeCp.fork('/some/other/worker.js', ['a'])
    assert.equal(passthroughCalls, 1)
    assert.equal(other.modulePath, '/some/other/worker.js')

    // Uninstalling restores the original fork
    uninstall()
    fakeCp.fork(agentPath, ['1234'])
    assert.equal(passthroughCalls, 2)
})

test('installConsoleListForkIntercept ignores late results after kill() and handles invalid PIDs', async () => {
    const fakeCp = {
        fork () {
            return new EventEmitter()
        },
    }

    const callbacks = []
    const uninstall = installConsoleListForkIntercept(fakeCp, (_agentPath, _pid, onResult) => {
        callbacks.push(onResult)
    })

    const child = fakeCp.fork('conpty_console_list_agent', ['777'])
    let messages = 0
    child.on('message', () => {
        messages++
    })
    child.kill()
    callbacks[0]([777])
    assert.equal(messages, 0)

    const invalidChild = fakeCp.fork('conpty_console_list_agent', ['0'])
    assert.equal(callbacks.length, 1)
    const emptyMsg = await new Promise(resolve => {
        invalidChild.on('message', resolve)
    })
    assert.deepEqual(emptyMsg, { consoleProcessList: [] })

    uninstall()
})
