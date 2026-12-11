#!/usr/bin/env node
/**
 * Non-destructive live E2E suite against a running `npm start` Tabby instance
 * using the Electron main-process Node Inspector (`127.0.0.1:9229`) and the
 * optional Tabby-MCP StreamableHTTP server (`127.0.0.1:3001`).
 *
 * Options:
 *   TABBY_INSPECT_URL  Inspector base URL (default: http://127.0.0.1:9229)
 *   TABBY_MCP_URL      Tabby-MCP base URL (default: http://127.0.0.1:3001)
 *   --skip-mcp         Skip Tabby-MCP endpoint checks
 */
import assert from 'node:assert/strict'
import http from 'node:http'

const INSPECT_URL = (process.env.TABBY_INSPECT_URL || 'http://127.0.0.1:9229').replace(/\/+$/, '')
const MCP_URL = (process.env.TABBY_MCP_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '')
const SKIP_MCP = process.argv.includes('--skip-mcp')

function httpJson (url) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, res => {
            let body = ''
            res.on('data', chunk => {
                body += chunk
            })
            res.on('end', () => {
                if (res.statusCode && res.statusCode >= 400) {
                    reject(new Error(`HTTP ${res.statusCode} from ${url}: ${body}`))
                    return
                }
                try {
                    resolve(JSON.parse(body))
                } catch (err) {
                    reject(new Error(`Invalid JSON from ${url}: ${err.message}`))
                }
            })
        })
        req.on('error', reject)
        req.setTimeout(5000, () => {
            req.destroy(new Error(`Timeout connecting to ${url}`))
        })
    })
}

async function evalInInspector (wsUrl, expression) {
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
        ws.onopen = resolve
        ws.onerror = () => reject(new Error(`Failed to connect WebSocket to ${wsUrl}`))
    })
    let nextId = 1
    const send = (method, params) => new Promise((resolve, reject) => {
        const reqId = nextId++
        const handler = ev => {
            const msg = JSON.parse(ev.data)
            if (msg.id === reqId) {
                ws.removeEventListener('message', handler)
                if (msg.error) {
                    reject(new Error(JSON.stringify(msg.error)))
                } else {
                    resolve(msg.result)
                }
            }
        }
        ws.addEventListener('message', handler)
        ws.send(JSON.stringify({ id: reqId, method, params }))
    })
    try {
        const res = await send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
        })
        if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || JSON.stringify(res.exceptionDetails))
        }
        return res.result.value
    } finally {
        ws.close()
    }
}

function makeMainEval (rendererCode) {
    return `(async () => {
        const _mod = process.getBuiltinModule('node:module');
        const _req = _mod.createRequire(process.cwd() + '/package.json');
        const { BrowserWindow } = _req('electron');
        const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed());
        if (!win) throw new Error('No live BrowserWindow');
        return await win.webContents.executeJavaScript(${JSON.stringify(rendererCode)}, true);
    })()`
}

async function runCheck (name, fn) {
    const started = Date.now()
    try {
        const detail = await fn()
        const ms = Date.now() - started
        const suffix = detail ? ` (${detail})` : ''
        console.log(`[PASS] ${name} [${ms}ms]${suffix}`)
        return true
    } catch (err) {
        const ms = Date.now() - started
        console.error(`[FAIL] ${name} [${ms}ms]: ${err?.stack || err}`)
        return false
    }
}

async function postMcp (url, sessionId, payload) {
    const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
    }
    if (sessionId) {
        headers['mcp-session-id'] = sessionId
    }
    const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
    })
    const newSessionId = res.headers.get('mcp-session-id') || sessionId
    const text = await res.text()
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${url}: ${text}`)
    }
    const contentType = res.headers.get('content-type') || ''
    let parsed
    if (contentType.includes('text/event-stream')) {
        const dataLines = text
            .split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trim())
            .filter(Boolean)
        assert.ok(dataLines.length > 0, `Empty SSE response from ${url}`)
        parsed = JSON.parse(dataLines[dataLines.length - 1])
    } else {
        parsed = JSON.parse(text)
    }
    if (parsed.error) {
        throw new Error(`MCP JSON-RPC error: ${JSON.stringify(parsed.error)}`)
    }
    return { result: parsed.result, sessionId: newSessionId }
}

async function main () {
    let targets
    try {
        targets = await httpJson(`${INSPECT_URL}/json`)
    } catch (err) {
        console.error(`Cannot reach Tabby Electron Inspector at ${INSPECT_URL}/json (${err.message}).`)
        console.error("Ensure Tabby is running via 'npm start' (--inspect enabled).")
        process.exit(1)
    }

    const wsUrl = targets?.[0]?.webSocketDebuggerUrl
    if (!wsUrl) {
        console.error(`No webSocketDebuggerUrl exposed at ${INSPECT_URL}/json`)
        process.exit(1)
    }

    let passed = 0
    let failed = 0
    const record = ok => {
        if (ok) {
            passed++
        } else {
            failed++
        }
    }

    // 1. Main process zero @electron/remote + live window
    record(await runCheck('Main process zero @electron/remote + live BrowserWindow', async () => {
        const res = await evalInInspector(wsUrl, `(() => {
            const _mod = process.getBuiltinModule('node:module');
            const _req = _mod.createRequire(process.cwd() + '/package.json');
            const { BrowserWindow, app } = _req('electron');
            const m = _req('module');
            const remoteHits = Object.keys(m._cache || {}).filter(k => k.includes('@electron/remote') || k.includes('@electron\\\\remote'));
            const liveWindows = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed()).length;
            return { version: app.getVersion(), liveWindows, remoteHits };
        })()`)
        assert.equal(res.remoteHits.length, 0, `Unexpected @electron/remote in main cache: ${res.remoteHits.join(', ')}`)
        assert.ok(res.liveWindows >= 1, 'Expected at least 1 live BrowserWindow')
        return `version=${res.version}, windows=${res.liveWindows}`
    }))

    // 2. Renderer zero @electron/remote + HostBridge & Window IPC surface
    record(await runCheck('Renderer zero @electron/remote + HostBridge IPC surface', async () => {
        const rendererCode = `(async () => {
            const { ipcRenderer } = require('electron');
            const mod = require('module');
            const remoteHits = Object.keys(mod._cache || {}).filter(k => k.includes('@electron/remote') || k.includes('@electron\\\\remote'));
            const ng = window.ng;
            const appRoot = ng.getComponent(document.querySelector('app-root'));
            const hostWindow = appRoot.hostWindow;

            const version = ipcRenderer.sendSync('app:get-version');
            const appPath = ipcRenderer.sendSync('app:get-app-path');
            const userData = ipcRenderer.sendSync('app:get-path', 'userData');
            const primaryDisplay = ipcRenderer.sendSync('screen:get-primary-display');
            const allDisplays = ipcRenderer.sendSync('screen:get-all-displays');
            const cursor = ipcRenderer.sendSync('app:get-cursor-screen-point');
            const dark = ipcRenderer.sendSync('native-theme:should-use-dark-colors');
            const hasWillDownload = ipcRenderer.sendSync('session:has-will-download-listeners');
            const winState = ipcRenderer.sendSync('window-get-state');

            const shortcutRes = ipcRenderer.sendSync('shell:read-shortcut-link', '__nonexistent_tabby_e2e_shortcut__.lnk');
            const shortcutRejected = shortcutRes?.ok === false && typeof shortcutRes?.error === 'string';

            return {
                remoteHits,
                api: {
                    isFocused: typeof hostWindow.isFocused === 'function',
                    getBounds: typeof hostWindow.getBounds === 'function',
                    flashFrame: typeof hostWindow.flashFrame === 'function',
                    hasDeprecatedGetWindow: typeof hostWindow.getWindow === 'function',
                },
                ipcs: {
                    version,
                    appPath: !!appPath,
                    userData: !!userData,
                    displayCount: Array.isArray(allDisplays) ? allDisplays.length : 0,
                    hasPrimaryDisplay: !!(primaryDisplay && primaryDisplay.bounds),
                    hasCursor: typeof cursor?.x === 'number' && typeof cursor?.y === 'number',
                    darkIsBool: typeof dark === 'boolean',
                    hasWillDownloadIsBool: typeof hasWillDownload === 'boolean',
                    hasWinState: typeof winState?.isMaximized === 'boolean' && typeof winState?.isFocused === 'boolean',
                    shortcutRejected,
                },
            };
        })()`
        const res = await evalInInspector(wsUrl, makeMainEval(rendererCode))
        assert.equal(res.remoteHits.length, 0, `Unexpected @electron/remote in renderer cache: ${res.remoteHits.join(', ')}`)
        assert.equal(res.api.isFocused, true)
        assert.equal(res.api.getBounds, true)
        assert.equal(res.api.flashFrame, true)
        assert.equal(res.api.hasDeprecatedGetWindow, false)
        assert.ok(res.ipcs.version)
        assert.equal(res.ipcs.appPath, true)
        assert.equal(res.ipcs.userData, true)
        assert.ok(res.ipcs.displayCount >= 1)
        assert.equal(res.ipcs.hasPrimaryDisplay, true)
        assert.equal(res.ipcs.hasCursor, true)
        assert.equal(res.ipcs.darkIsBool, true)
        assert.equal(res.ipcs.hasWillDownloadIsBool, true)
        assert.equal(res.ipcs.hasWinState, true)
        assert.equal(res.ipcs.shortcutRejected, true)
        return `displays=${res.ipcs.displayCount}, version=${res.ipcs.version}`
    }))

    // 3. Clipboard IPC round-trip (non-destructive)
    record(await runCheck('Clipboard IPC round-trip (restores original)', async () => {
        const rendererCode = `(async () => {
            const { ipcRenderer } = require('electron');
            const original = ipcRenderer.sendSync('app:clipboard-read');
            const probe = 'TABBY_E2E_剪贴板_' + Date.now() + '\\nline2';
            try {
                ipcRenderer.send('app:clipboard-write', { text: probe });
                const readBack = ipcRenderer.sendSync('app:clipboard-read');
                return { probe, readBack };
            } finally {
                ipcRenderer.send('app:clipboard-write', { text: original || '' });
            }
        })()`
        const res = await evalInInspector(wsUrl, makeMainEval(rendererCode))
        assert.equal(res.readBack, res.probe)
        return 'Unicode + multiline round-trip verified'
    }))

    // 4. PowerSaveBlocker IPC
    record(await runCheck('PowerSaveBlocker start/stop verified in main process', async () => {
        const res = await evalInInspector(wsUrl, `(async () => {
            const _mod = process.getBuiltinModule('node:module');
            const _req = _mod.createRequire(process.cwd() + '/package.json');
            const { BrowserWindow, powerSaveBlocker } = _req('electron');
            const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed());
            const id = await win.webContents.executeJavaScript(
                \`require('electron').ipcRenderer.sendSync('power-save-blocker:start', 'prevent-app-suspension')\`,
                true
            );
            let startedAfterStart = false;
            let startedAfterStop = true;
            try {
                startedAfterStart = powerSaveBlocker.isStarted(id);
            } finally {
                await win.webContents.executeJavaScript(
                    \`require('electron').ipcRenderer.send('power-save-blocker:stop', \${JSON.stringify(id)})\`,
                    true
                );
                startedAfterStop = powerSaveBlocker.isStarted(id);
            }
            return { id, startedAfterStart, startedAfterStop };
        })()`)
        assert.equal(typeof res.id, 'number')
        assert.equal(res.startedAfterStart, true)
        assert.equal(res.startedAfterStop, false)
        return `id=${res.id}`
    }))

    // 5. Plugin contracts & Native Transfers suppression
    record(await runCheck('Plugin DI & native transfers suppression contract', async () => {
        const rendererCode = `(async () => {
            const ng = window.ng;
            const appRoot = ng.getComponent(document.querySelector('app-root'));
            const appSvc = appRoot.app;
            const probeId = '__tabby_e2e_probe__';
            const before = appSvc.isNativeTransfersMenuSuppressed;
            appSvc.setNativeTransfersMenuSuppressed(probeId, true);
            const during = appSvc.isNativeTransfersMenuSuppressed;
            appSvc.setNativeTransfersMenuSuppressed(probeId, false);
            const after = appSvc.isNativeTransfersMenuSuppressed;

            const sidebarEl = document.querySelector('sidebar-plus-tree');
            const sidebarComp = sidebarEl ? ng.getComponent(sidebarEl) : null;
            let hiddenWhileSuppressed = null;
            let dropdownOpenWhileSuppressed = null;
            const hasLegacyBodyClass = document.body.classList.contains('sidebar-plus-hide-native-transfers');

            if (sidebarComp && after) {
                const origTransfers = [...(appRoot.activeTransfers || [])];
                const fakeTransfer = {
                    getName: () => '__e2e_dummy__',
                    getSize: () => 100,
                    getCompletedBytes: () => 50,
                    getSpeed: () => 10,
                    getStatus: () => 'in-progress',
                    isComplete: () => false,
                    isCancelled: () => false,
                    cancel: () => {},
                };
                try {
                    appRoot.activeTransfers = [...origTransfers, fakeTransfer];
                    if (typeof ng.applyChanges === 'function') ng.applyChanges(appRoot);
                    await new Promise(r => setTimeout(r, 50));
                    const btn = document.querySelector('.btn-group.background > div[ngbdropdown] > button[ngbdropdowntoggle]');
                    hiddenWhileSuppressed = btn ? btn.hidden : null;
                    dropdownOpenWhileSuppressed = appRoot.activeTransfersDropdown
                        ? appRoot.activeTransfersDropdown.isOpen()
                        : false;
                } finally {
                    appRoot.activeTransfers = origTransfers;
                    if (typeof ng.applyChanges === 'function') ng.applyChanges(appRoot);
                }
            }

            return {
                before,
                during,
                after,
                hasLegacyBodyClass,
                sidebarMounted: !!sidebarComp,
                profileEditHostCtor: sidebarComp?.profileEditHost?.constructor?.name || null,
                hiddenWhileSuppressed,
                dropdownOpenWhileSuppressed,
            };
        })()`
        const res = await evalInInspector(wsUrl, makeMainEval(rendererCode))
        assert.equal(res.during, true)
        assert.equal(res.after, res.before)
        assert.equal(res.hasLegacyBodyClass, false)
        if (res.sidebarMounted) {
            assert.equal(res.profileEditHostCtor, 'SettingsProfileEditHost')
            assert.equal(res.after, true)
            assert.equal(res.hiddenWhileSuppressed, true)
            assert.equal(res.dropdownOpenWhileSuppressed, false)
        }
        return `sidebar=${res.sidebarMounted}, suppressed=${res.after}`
    }))

    // 6. Interactive PTY round-trip + PID + detach/attach + exit
    record(await runCheck('Interactive PTY spawn, PID (>0), detach/attach, I/O, exit', async () => {
        const rendererCode = `(async () => {
            const { ipcRenderer } = require('electron');
            const CRLF = String.fromCharCode(13, 10);
            const shellCmd = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
            const env = Object.assign({}, process.env);
            const id = ipcRenderer.sendSync('pty:spawn', shellCmd, [], {
                name: 'xterm-256color',
                cols: 80,
                rows: 24,
                cwd: process.cwd(),
                env,
            });
            if (!id) throw new Error('pty:spawn returned empty id');

            let output = '';
            let exited = false;
            const dataCh = 'pty:' + id + ':data';
            const exitCh = 'pty:' + id + ':exit';
            const onData = (_e, chunk) => {
                output += Buffer.from(chunk).toString('utf8');
                ipcRenderer.send('pty:ack-data', id, chunk.length || 1);
            };
            const onExit = () => {
                exited = true;
            };
            ipcRenderer.on(dataCh, onData);
            ipcRenderer.on(exitCh, onExit);

            try {
                const pid = await ipcRenderer.invoke('pty:get-pid', id);

                ipcRenderer.send('pty:detach', id);
                const reattached = ipcRenderer.sendSync('pty:attach', id);

                ipcRenderer.send('pty:write', id, Buffer.from('echo TABBY_E2E_PTY_OK' + CRLF));
                const t0 = Date.now();
                while (!output.includes('TABBY_E2E_PTY_OK') && Date.now() - t0 < 8000) {
                    await new Promise(r => setTimeout(r, 50));
                }
                const matched = output.includes('TABBY_E2E_PTY_OK');

                ipcRenderer.send('pty:resize', id, 100, 30);

                ipcRenderer.send('pty:write', id, Buffer.from('exit' + CRLF));
                const t1 = Date.now();
                while (!exited && Date.now() - t1 < 8000) {
                    await new Promise(r => setTimeout(r, 50));
                }

                await new Promise(r => setTimeout(r, 200));
                const pidAfterExit = await ipcRenderer.invoke('pty:get-pid', id);

                return { id, pid, reattached, matched, exited, pidAfterExit };
            } finally {
                ipcRenderer.off(dataCh, onData);
                ipcRenderer.off(exitCh, onExit);
                ipcRenderer.send('pty:kill', id);
            }
        })()`
        const res = await evalInInspector(wsUrl, makeMainEval(rendererCode))
        assert.ok(res.pid > 0, `Expected live PTY pid > 0, got ${res.pid}`)
        assert.equal(res.reattached, true)
        assert.equal(res.matched, true)
        assert.equal(res.exited, true)
        assert.equal(res.pidAfterExit, 0)
        return `pid=${res.pid}, reattached=${res.reattached}`
    }))

    // 7. Tabby-MCP StreamableHTTP check
    if (!SKIP_MCP) {
        record(await runCheck('Tabby-MCP /health & StreamableHTTP tools/list/list_tabs', async () => {
            const health = await httpJson(`${MCP_URL}/health`)
            assert.equal(health.status, 'ok')

            const initRes = await postMcp(`${MCP_URL}/mcp`, null, {
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-03-26',
                    capabilities: {},
                    clientInfo: { name: 'tabby-e2e-live', version: '1.0.0' },
                },
            })
            const sessionId = initRes.sessionId

            await fetch(`${MCP_URL}/mcp`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
                },
                body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
            })

            const toolsRes = await postMcp(`${MCP_URL}/mcp`, sessionId, {
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/list',
            })
            const tools = toolsRes.result?.tools || []
            assert.ok(tools.length > 0, 'Expected tools/list to return tools')

            await postMcp(`${MCP_URL}/mcp`, sessionId, {
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: { name: 'list_tabs', arguments: {} },
            })
            await postMcp(`${MCP_URL}/mcp`, sessionId, {
                jsonrpc: '2.0',
                id: 4,
                method: 'tools/call',
                params: { name: 'list_profiles', arguments: {} },
            })

            if (sessionId) {
                await fetch(`${MCP_URL}/mcp`, {
                    method: 'DELETE',
                    headers: { 'mcp-session-id': sessionId },
                }).catch(() => {})
            }
            return `version=${health.version}, tools=${tools.length}`
        }))
    } else {
        console.log('[SKIP] Tabby-MCP checks skipped (--skip-mcp)')
    }

    console.log(`\nLive E2E summary: ${passed} passed, ${failed} failed`)
    if (failed > 0) {
        process.exit(1)
    }
}

main().catch(err => {
    console.error(err)
    process.exit(1)
})
