import { LRUCache } from 'lru-cache'
import * as fs from 'fs'
const lru = new LRUCache<string, string>({ ttl: 250, ttlAutopurge: true })
const origRealpath = fs.realpathSync
const origRealpathBound = origRealpath.bind(fs)

// NB: The biggest offender of thrashing realpathSync is the node module system
// itself, which we can't get into via any sane means.
const cachedRealpath = Object.assign(
    function (p: fs.PathLike, options?: any): any {
        const encoding: string|undefined = typeof options === 'string' ? options : options?.encoding
        if (encoding === 'buffer' || typeof p !== 'string') {
            return origRealpathBound(p, options)
        }
        const key = encoding ? `${encoding}:${p}` : p
        let r = lru.get(key)
        if (r) {
            return r
        }

        r = origRealpathBound(p, options) as string
        lru.set(key, r)
        return r
    },
    { 'native': origRealpath.native },
)
require('fs').realpathSync = cachedRealpath as unknown as typeof fs.realpathSync
