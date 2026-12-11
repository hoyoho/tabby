import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
    Pane,
    SplitContainer,
    PANE_MIN_SIZE,
    addPaneInto,
    cleanNode,
    collectPanes,
    findPaneForTab,
    findParentContainer,
    minSizeOf,
} from '../tabby-core/src/components/workspace.layout.ts'

function fakeSession (name) {
    return { name }
}

test('addPaneInto splits same-orientation siblings in half and wraps mismatched orientations', () => {
    const root = new SplitContainer()
    root.orientation = 'h'
    const s1 = fakeSession('s1')
    const p1 = new Pane(s1)
    root.children = [p1]
    root.ratios = [1]

    const p2 = new Pane(fakeSession('s2'))
    addPaneInto(root, p2, p1, 'r')
    assert.equal(root.children.length, 2)
    assert.deepEqual(root.ratios, [0.5, 0.5])

    const p3 = new Pane(fakeSession('s3'))
    addPaneInto(root, p3, p2, 'b')
    assert.equal(root.children.length, 2)
    const wrapped = root.children[1]
    assert.ok(wrapped instanceof SplitContainer)
    assert.equal(wrapped.orientation, 'v')
    assert.deepEqual(wrapped.children, [p2, p3])
    assert.deepEqual(wrapped.ratios, [1, 1])
})

test('findPaneForTab and findParentContainer resolve nested tabs and panes', () => {
    const s1 = fakeSession('s1')
    const s2 = fakeSession('s2')
    const p1 = new Pane(s1)
    const p2 = new Pane(s2)

    const nested = new SplitContainer()
    nested.orientation = 'v'
    nested.children = [p2]
    nested.ratios = [1]

    const root = new SplitContainer()
    root.orientation = 'h'
    root.children = [p1, nested]
    root.ratios = [0.5, 0.5]

    assert.equal(findPaneForTab(root, s1), p1)
    assert.equal(findPaneForTab(root, s2), p2)
    assert.equal(findPaneForTab(root, fakeSession('missing')), null)

    assert.equal(findParentContainer(root, p1), root)
    assert.equal(findParentContainer(root, s1), root)
    assert.equal(findParentContainer(root, p2), nested)
    assert.equal(findParentContainer(root, s2), nested)
    assert.equal(findParentContainer(root, nested), root)
})

test('cleanNode prunes empty panes, transfers ratio to neighbor, and hoists single survivors', () => {
    const p1 = new Pane(fakeSession('s1'))
    const p2 = new Pane() // empty
    const p3 = new Pane(fakeSession('s3'))

    const root = new SplitContainer()
    root.orientation = 'h'
    root.children = [p1, p2, p3]
    root.ratios = [0.2, 0.3, 0.5]

    const cleaned = cleanNode(root)
    assert.equal(cleaned, root)
    assert.deepEqual(root.children, [p1, p3])
    assert.ok(Math.abs(root.ratios[0] - 0.2) < 1e-9)
    assert.ok(Math.abs(root.ratios[1] - 0.8) < 1e-9)

    // Removing p3 leaves only p1, which is hoisted out of the container
    p3.tabs = []
    const hoisted = cleanNode(root)
    assert.equal(hoisted, p1)

    // Removing p1 leaves nothing
    p1.tabs = []
    assert.equal(cleanNode(root), null)
})

test('minSizeOf and collectPanes aggregate along split axes', () => {
    const p1 = new Pane(fakeSession('s1'))
    const p2 = new Pane(fakeSession('s2'))
    const p3 = new Pane(fakeSession('s3'))

    const rightCol = new SplitContainer()
    rightCol.orientation = 'v'
    rightCol.children = [p2, p3]
    rightCol.ratios = [0.5, 0.5]

    const root = new SplitContainer()
    root.orientation = 'h'
    root.children = [p1, rightCol]
    root.ratios = [0.5, 0.5]

    assert.deepEqual(collectPanes(root), [p1, p2, p3])
    assert.equal(minSizeOf(root, 'w'), PANE_MIN_SIZE * 2)
    assert.equal(minSizeOf(root, 'h'), PANE_MIN_SIZE * 2)
})
