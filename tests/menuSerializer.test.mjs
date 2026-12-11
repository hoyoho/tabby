import { test } from 'node:test'
import assert from 'node:assert/strict'

import { serializeMenuTemplate } from '../tabby-electron/src/menuSerializer.ts'

test('serializeMenuTemplate strips click functions into clickIds and preserves nested submenus', () => {
    const callbacks = new Map()
    let seq = 0
    const serialized = serializeMenuTemplate([
        {
            label: 'Copy',
            accelerator: 'CmdOrCtrl+C',
            click: () => 'copied',
        },
        {
            type: 'separator',
        },
        {
            label: 'More',
            submenu: [
                {
                    label: 'Nested',
                    enabled: false,
                    click: () => 'nested',
                },
            ],
        },
    ], fn => {
        const id = `cb-${++seq}`
        callbacks.set(id, fn)
        return id
    })

    assert.equal(serialized[0].label, 'Copy')
    assert.equal(serialized[0].accelerator, 'CmdOrCtrl+C')
    assert.equal(serialized[0].clickId, 'cb-1')
    assert.equal('click' in serialized[0], false)

    assert.equal(serialized[1].type, 'separator')
    assert.equal(serialized[1].clickId, undefined)

    assert.equal(serialized[2].submenu?.[0].label, 'Nested')
    assert.equal(serialized[2].submenu?.[0].enabled, false)
    assert.equal(serialized[2].submenu?.[0].clickId, 'cb-2')
    assert.equal('click' in serialized[2].submenu[0], false)

    assert.equal(callbacks.get('cb-1')(), 'copied')
    assert.equal(callbacks.get('cb-2')(), 'nested')
})
