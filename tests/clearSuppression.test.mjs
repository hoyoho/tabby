import { test } from 'node:test'
import assert from 'node:assert/strict'

import { shouldArmClearSuppression } from '../tabby-terminal/src/frontends/clearSuppression.ts'

test('arms clear suppression for a newly started Windows local session', () => {
    assert.equal(shouldArmClearSuppression(true, 'local', false), true)
})

test('does not arm clear suppression for SSH sessions', () => {
    // Regression: a restored SSH tab has no ConPTY startup clear, so an armed
    // flag would swallow the first `clear` the user types.
    assert.equal(shouldArmClearSuppression(true, 'ssh', false), false)
    assert.equal(shouldArmClearSuppression(true, 'telnet', false), false)
    assert.equal(shouldArmClearSuppression(true, 'serial', false), false)
})

test('does not arm clear suppression for a live local PTY transfer', () => {
    // A moved/reattached PTY is already running and sends no startup clear.
    assert.equal(shouldArmClearSuppression(true, 'local', true), false)
})

test('does not arm clear suppression outside Windows', () => {
    assert.equal(shouldArmClearSuppression(false, 'local', false), false)
})
