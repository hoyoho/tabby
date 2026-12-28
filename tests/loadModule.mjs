import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

// Exercise TypeScript modules without booting Angular or a native Electron host.
export function loadModule (file, dependencies) {
    const url = new URL(file, import.meta.url)
    const require = createRequire(url)
    const { outputText } = ts.transpileModule(readFileSync(url, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, experimentalDecorators: true },
    })
    const exports = {}
    compileFunction(outputText, ['exports', 'require', '__dirname'], { filename: url.href })(
        exports, id => dependencies[id] ?? require(id), dirname(fileURLToPath(url)),
    )
    return exports
}
