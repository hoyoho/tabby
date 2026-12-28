#!/usr/bin/env node
/* eslint-disable @typescript-eslint/prefer-nullish-coalescing */
import { build as builder } from 'electron-builder'
import * as vars from './vars.mjs'
import { stageBundledConpty } from './stage-conpty.mjs'
import { execFileSync } from 'child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import path from 'node:path'

const isTag = (process.env.GITHUB_REF || process.env.BUILD_SOURCEBRANCH || '').startsWith('refs/tags/')
const keypair = process.env.SM_KEYPAIR_ALIAS

console.log('Signing enabled:', !!keypair)

const arch = process.env.ARCH === 'arm64' ? 'arm64' : 'x64'
const cachedVcRedistPath = path.resolve(`build/vc_redist.${arch}.exe`)
const vcRedistPath = path.resolve('build/vc_redist.exe')

function verifyMicrosoftAuthenticode (filePath) {
    if (process.env.VC_REDIST_SHA256) {
        const digest = createHash('sha256').update(readFileSync(filePath)).digest('hex')
        if (digest.toLowerCase() !== process.env.VC_REDIST_SHA256.trim().toLowerCase()) {
            throw new Error(`SHA-256 mismatch on ${filePath}: got ${digest}`)
        }
    }
    if (process.platform !== 'win32') {
        if (!process.env.VC_REDIST_SHA256 && process.env.ALLOW_UNVERIFIED_VC_REDIST !== '1') {
            throw new Error(`Cannot verify Windows Authenticode signature on ${filePath} from ${process.platform}; set VC_REDIST_SHA256 to pin the binary hash (or ALLOW_UNVERIFIED_VC_REDIST=1 to bypass).`)
        }
        return
    }
    const escaped = filePath.replace(/'/g, '\'\'')
    const script = `$sig = Get-AuthenticodeSignature -LiteralPath '${escaped}'; Write-Output "$($sig.Status)|$($sig.SignerCertificate.Subject)"`
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim()
    const [status, subject = ''] = output.split('|')
    if (status !== 'Valid' || !/\b(?:CN|O)=Microsoft Corporation\b/i.test(subject)) {
        throw new Error(`Invalid Authenticode signature on ${filePath}: ${output}`)
    }
}

if (!existsSync(cachedVcRedistPath)) {
    const url = `https://aka.ms/vs/17/release/vc_redist.${arch}.exe`
    console.log('VC++ redistributable not found, downloading:', url)
    const response = await fetch(url)
    if (!response.ok) {
        throw new Error(`Failed to download ${url}: HTTP ${response.status}`)
    }
    const body = Buffer.from(await response.arrayBuffer())
    if (body.length < 1024 * 1024 || body[0] !== 0x4d || body[1] !== 0x5a) {
        throw new Error(`Downloaded VC++ redistributable from ${url} is not a valid PE executable`)
    }
    const tmpPath = `${cachedVcRedistPath}.tmp-${process.pid}`
    writeFileSync(tmpPath, body)
    try {
        verifyMicrosoftAuthenticode(tmpPath)
        renameSync(tmpPath, cachedVcRedistPath)
    } catch (err) {
        try { unlinkSync(tmpPath) } catch { /* ignore */ }
        throw err
    }
    console.log('Saved:', cachedVcRedistPath, '(', body.length, 'bytes )')
} else {
    verifyMicrosoftAuthenticode(cachedVcRedistPath)
}
copyFileSync(cachedVcRedistPath, vcRedistPath)

// Packaging must own the ConPTY payload: build/Release is wiped by any native
// rebuild, and electron-builder only unpacks what is on disk here. Staging it
// now makes the installer independent of whether build-native ran last.
stageBundledConpty()

builder({
    dir: true,
    win: ['nsis', 'zip'],
    x64: process.env.ARCH === 'x64',
    arm64: process.env.ARCH === 'arm64',
    config: {
        extraMetadata: {
            version: vars.version,
        },
        publish: process.env.GITHUB_TOKEN ? [
            {
                provider: 'github',
                channel: `latest-${process.env.ARCH}`,
            },
        ] : undefined,
        forceCodeSigning: !!keypair,
        win: {
            signtoolOptions: {
                certificateSha1: process.env.SM_CODE_SIGNING_CERT_SHA1_HASH,
                publisherName: process.env.SM_PUBLISHER_NAME,
                signingHashAlgorithms: ['sha256'],
                sign: keypair ? async function (configuration) {
                    console.log('Signing', configuration)
                    if (configuration.path) {
                        try {
                            const args = ['sign', `--keypair-alias=${keypair}`, '--input', String(configuration.path)]
                            console.log('smctl', args.join(' '))
                            const out = execFileSync('smctl', args)
                            if (out.toString().includes('FAILED')) {
                                throw new Error(out.toString())
                            }
                            console.log(out.toString())
                        } catch (e) {
                            console.error(`Failed to sign ${configuration.path}`)
                            if (e.stdout) {
                                console.error('stdout:', e.stdout.toString())
                            }
                            if (e.stderr) {
                                console.error('stderr:', e.stderr.toString())
                            }
                            console.error(e)
                            process.exit(1)
                        }
                    }
                } : undefined,
            },
        },
    },

    publish: (process.env.GITHUB_TOKEN && isTag) ? 'always' : 'never',
}).catch(e => {
    console.error(e)
    process.exit(1)
})
