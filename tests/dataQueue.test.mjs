import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DataQueue } from '../app/lib/dataQueue.ts'

function drain (rounds = 4) {
    let promise = Promise.resolve()
    for (let i = 0; i < rounds; i++) {
        promise = promise.then(() => new Promise(resolve => setImmediate(resolve)))
    }
    return promise
}

test('DataQueue emits bounded chunks and drains the backlog', async () => {
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data.toString()), {
        maxChunk: 4,
        maxInFlight: 8,
    })

    queue.push(Buffer.from('abcdefghij'))
    await drain()

    assert.deepEqual(chunks, ['abcd', 'efgh', 'ij'])
})

test('DataQueue stops emitting after the in-flight window is exceeded', async () => {
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data.toString()), {
        maxChunk: 4,
        maxInFlight: 4,
    })

    queue.push(Buffer.from('abcdefghijkl'))
    await drain()
    assert.deepEqual(chunks, ['abcd', 'efgh'])

    queue.ack(4)
    await drain()
    assert.deepEqual(chunks, ['abcd', 'efgh', 'ijkl'])
})

test('DataQueue pauses and resumes the producer around the window', async () => {
    let pauses = 0
    let resumes = 0
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data.toString()), {
        maxChunk: 4,
        maxInFlight: 4,
        pause: () => { pauses++ },
        resume: () => { resumes++ },
    })

    queue.push(Buffer.from('abcdefghijkl'))
    await drain()
    assert.equal(pauses, 1)
    assert.equal(resumes, 0)

    queue.ack(8)
    await drain()
    assert.equal(resumes, 1)
    assert.deepEqual(chunks, ['abcd', 'efgh', 'ijkl'])
})

test('DataQueue stops emitting after stop()', async () => {
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data.toString()), {
        maxChunk: 4,
        maxInFlight: 8,
    })

    queue.stop()
    queue.push(Buffer.from('abcdefgh'))
    await drain()
    assert.deepEqual(chunks, [])
})

test('DataQueue.resumeDelivery resumes a paused producer and drains backlog', async () => {
    let pauses = 0
    let resumes = 0
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data.toString()), {
        maxChunk: 4,
        maxInFlight: 4,
        pause: () => { pauses++ },
        resume: () => { resumes++ },
    })

    queue.push(Buffer.from('abcdefghijkl'))
    await drain()
    assert.equal(pauses, 1)
    assert.equal(resumes, 0)
    assert.deepEqual(chunks, ['abcd', 'efgh'])

    queue.resumeDelivery()
    await drain()
    assert.equal(resumes, 1)
    assert.deepEqual(chunks, ['abcd', 'efgh', 'ijkl'])
})

test('DataQueue.flush drains all buffered bytes synchronously in bounded chunks', () => {
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data), {
        maxChunk: 100 * 1024,
        maxInFlight: 500 * 1024,
    })

    // First 100 KiB emits immediately; remaining 28 KiB stays queued for next tick.
    queue.push(Buffer.alloc(128 * 1024, 0x5a))
    assert.equal(chunks.length, 1)
    assert.equal(chunks[0].length, 100 * 1024)

    // Flushing before exit/close emits the remaining 28 KiB synchronously.
    queue.flush()
    assert.equal(chunks.length, 2)
    assert.equal(chunks[1].length, 28 * 1024)
})

test('DataQueue.ack ignores NaN, Infinity, zero, and negative lengths', async () => {
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data.toString()), {
        maxChunk: 4,
        maxInFlight: 4,
    })

    queue.push(Buffer.from('abcdefghijkl'))
    await drain()
    assert.deepEqual(chunks, ['abcd', 'efgh'])

    queue.ack(Number.NaN)
    queue.ack(Number.POSITIVE_INFINITY)
    queue.ack(0)
    queue.ack(-100)
    await drain()
    assert.deepEqual(chunks, ['abcd', 'efgh'])

    queue.ack(4)
    await drain()
    assert.deepEqual(chunks, ['abcd', 'efgh', 'ijkl'])
})

test('DataQueue.setDeliveryPaused buffers data while no renderer is attached and drains on resume', async () => {
    let pauses = 0
    let resumes = 0
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data.toString()), {
        maxChunk: 4,
        maxInFlight: 8,
        pause: () => { pauses++ },
        resume: () => { resumes++ },
    })

    queue.setDeliveryPaused(true)
    assert.equal(pauses, 1)

    queue.push(Buffer.from('hello-world'))
    await drain()
    // Zero bytes emitted while paused — nothing lost into an empty attacher set.
    assert.deepEqual(chunks, [])

    queue.setDeliveryPaused(false)
    await drain()
    assert.equal(resumes, 1)
    assert.deepEqual(chunks, ['hell', 'o-wo', 'rld'])
})

test('DataQueue pauses immediately once inFlight exceeds maxInFlight and caps maxBufferBytes', async () => {
    let pauses = 0
    const chunks = []
    const queue = new DataQueue(data => chunks.push(data.toString()), {
        maxChunk: 4,
        maxInFlight: 3,
        maxBufferBytes: 8,
        pause: () => { pauses++ },
    })

    // First 4-byte emit immediately exceeds maxInFlight (3) and pauses synchronously.
    queue.push(Buffer.from('abcdefghijkl'))
    assert.equal(chunks.length, 1)
    assert.equal(pauses, 1)

    // Pushing more while paused drops oldest buffered chunks beyond 8 bytes.
    queue.push(Buffer.from('mnop'))
    queue.push(Buffer.from('qrst'))
    queue.resumeDelivery()
    queue.ack(4)
    await drain()
    const tail = chunks.slice(1).join('')
    assert.ok(tail.endsWith('qrst'))
    assert.ok(tail.length <= 8)
})
