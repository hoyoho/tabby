/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { AfterViewInit, Component, ElementRef, Input, OnChanges, ViewChild } from '@angular/core'
import { BaseComponent } from './base.component'

const SVG_NS = 'http://www.w3.org/2000/svg'

// Strictly geometric/paint SVG elements only — omit HTML integration points
// (`title`, `desc`, `foreignObject`) and active elements (`script`, `style`,
// `animate`, `set`, `image`) so XML-to-HTML mXSS is impossible. `<symbol>` and
// `<use>` are allowed only with local `#id` fragments and non-nested depth.
const ALLOWED_SVG_TAGS = new Map<string, string>([
    ['svg', 'svg'],
    ['g', 'g'],
    ['path', 'path'],
    ['circle', 'circle'],
    ['ellipse', 'ellipse'],
    ['rect', 'rect'],
    ['line', 'line'],
    ['polyline', 'polyline'],
    ['polygon', 'polygon'],
    ['defs', 'defs'],
    ['symbol', 'symbol'],
    ['use', 'use'],
    ['lineargradient', 'linearGradient'],
    ['radialgradient', 'radialGradient'],
    ['stop', 'stop'],
    ['clippath', 'clipPath'],
    ['mask', 'mask'],
])

const ALLOWED_SVG_ATTRS = new Set([
    'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
    'd', 'points', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap',
    'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-opacity',
    'opacity', 'transform', 'offset', 'stop-color', 'stop-opacity', 'gradientunits',
    'gradienttransform', 'maskunits', 'maskcontentunits', 'clippathunits',
    'preserveaspectratio', 'id', 'class', 'clip-rule', 'clip-path', 'mask',
])

// Paint-only inline CSS properties promoted from `style="..."` into clean SVG
// presentation attributes (so Inkscape/Illustrator icons retain their colors
// without ever emitting a raw `style` attribute).
const PROMOTABLE_STYLE_PROPS = new Set([
    'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap',
    'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset',
    'stroke-opacity', 'opacity', 'stop-color', 'stop-opacity', 'clip-rule', 'clip-path', 'mask',
])

const LOCAL_FRAGMENT_URL_RE = /^url\(['"]?#([a-zA-Z0-9_-]+)['"]?\)$/
const LOCAL_HREF_RE = /^#([a-zA-Z0-9_-]+)$/
const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/
const REF_ONLY_ATTRS = new Set(['clip-path', 'mask'])
const MAX_SVG_USE_ELEMENTS = 16

let svgScopeCounter = 0

function sanitizeSVGAttrValue (name: string, rawValue: string, idPrefix: string): string|null {
    // Reject CSS backslash escapes (e.g. `u\72l(https://...)`) that Chromium
    // decodes inside SVG presentation attributes.
    if (rawValue.includes('\\')) {
        return null
    }
    const normalizedVal = rawValue.replace(/[\x00-\x20]/g, '').toLowerCase()
    if (
        normalizedVal.includes('javascript:') ||
        normalizedVal.includes('vbscript:') ||
        normalizedVal.includes('data:')
    ) {
        return null
    }
    const localRefMatch = LOCAL_FRAGMENT_URL_RE.exec(normalizedVal)
    if (REF_ONLY_ATTRS.has(name)) {
        if (normalizedVal === 'none') {
            return 'none'
        }
        if (localRefMatch) {
            const origId = LOCAL_FRAGMENT_URL_RE.exec(rawValue.replace(/[\x00-\x20]/g, ''))?.[1]
            return origId ? `url(#${idPrefix}${origId})` : null
        }
        return null
    }
    if (normalizedVal.includes('url(')) {
        if (!localRefMatch) {
            return null
        }
        const origId = LOCAL_FRAGMENT_URL_RE.exec(rawValue.replace(/[\x00-\x20]/g, ''))?.[1]
        return origId ? `url(#${idPrefix}${origId})` : null
    }
    return rawValue
}

/**
 * Parses an SVG icon string with an XML parser and reconstructs a clean SVG
 * DOM tree containing only whitelisted SVG-namespace elements and attributes.
 * All non-element nodes (including CDATA sections, text, comments, and
 * processing instructions) are dropped, CSS escape backslashes are rejected,
 * safe paint-only inline `style` declarations are promoted to presentation
 * attributes, and `id` / `url(#id)` / `<use href="#id">` references are
 * isolated under a per-icon prefix.
 */
export function buildSanitizedSVG (raw: string): Element|null {
    if (typeof DOMParser === 'undefined') {
        return null
    }
    const doc = new DOMParser().parseFromString(raw, 'image/svg+xml')
    const root = doc.documentElement
    if (
        root.namespaceURI !== SVG_NS ||
        root.localName !== 'svg' ||
        doc.querySelector('parsererror')
    ) {
        return null
    }
    const targetDoc = typeof document !== 'undefined' ? document : doc
    const idPrefix = `tabby-svg-${++svgScopeCounter}-`
    let useCount = 0
    const rebuild = (source: Element, insideSymbolOrDefs: boolean): Element|null => {
        if (source.namespaceURI !== SVG_NS) {
            return null
        }
        const lowerTag = source.localName.toLowerCase()
        const canonicalTag = ALLOWED_SVG_TAGS.get(lowerTag)
        if (!canonicalTag) {
            return null
        }
        if (lowerTag === 'use') {
            // Prevent nested `<use>` chains (SVG billion-laughs DoS).
            if (insideSymbolOrDefs || ++useCount > MAX_SVG_USE_ELEMENTS) {
                return null
            }
        }
        const clean = targetDoc.createElementNS(SVG_NS, canonicalTag)
        for (const attr of Array.from(source.attributes)) {
            const name = attr.name.toLowerCase()
            // Allow local `#id` fragments on `<use href="#...">` / `<use xlink:href="#...">`
            // and normalize to SVG2 `href="#<scoped-id>"`.
            if (lowerTag === 'use' && (name === 'href' || name === 'xlink:href')) {
                const match = LOCAL_HREF_RE.exec(attr.value.trim())
                if (match) {
                    clean.setAttribute('href', `#${idPrefix}${match[1]}`)
                }
                continue
            }
            if (attr.name.includes(':')) {
                continue
            }
            if (name === 'style') {
                // Promote safe paint-only inline declarations to presentation
                // attributes without emitting a `style` attribute.
                for (const decl of attr.value.split(';')) {
                    const colonIdx = decl.indexOf(':')
                    if (colonIdx <= 0) {
                        continue
                    }
                    const prop = decl.slice(0, colonIdx).trim().toLowerCase()
                    const val = decl.slice(colonIdx + 1).trim()
                    if (!PROMOTABLE_STYLE_PROPS.has(prop) || !val) {
                        continue
                    }
                    const safeVal = sanitizeSVGAttrValue(prop, val, idPrefix)
                    if (safeVal !== null && !clean.hasAttribute(prop)) {
                        clean.setAttribute(prop, safeVal)
                    }
                }
                continue
            }
            if (!ALLOWED_SVG_ATTRS.has(name)) {
                continue
            }
            if (name === 'id') {
                if (SAFE_ID_RE.test(attr.value)) {
                    clean.setAttribute('id', `${idPrefix}${attr.value}`)
                }
                continue
            }
            const safeVal = sanitizeSVGAttrValue(name, attr.value, idPrefix)
            if (safeVal !== null) {
                clean.setAttribute(attr.name, safeVal)
            }
        }
        if (lowerTag === 'use' && !clean.hasAttribute('href')) {
            return null
        }
        const childInSymbolOrDefs = insideSymbolOrDefs || lowerTag === 'symbol' || lowerTag === 'defs'
        for (const child of Array.from(source.childNodes)) {
            // Only rebuild whitelisted SVG element children; drop text, CDATA,
            // comments, and processing instructions unconditionally.
            if (child.nodeType !== 1) {
                continue
            }
            const rebuilt = rebuild(child as Element, childInSymbolOrDefs)
            if (rebuilt) {
                clean.appendChild(rebuilt)
            }
        }
        return clean
    }
    return rebuild(root, false)
}

export function sanitizeIconHTML (raw: string): string {
    const svg = buildSanitizedSVG(raw)
    if (!svg || typeof XMLSerializer === 'undefined') {
        return ''
    }
    return new XMLSerializer().serializeToString(svg)
}

/** @hidden */
@Component({
    selector: 'profile-icon',
    templateUrl: './profileIcon.component.pug',
    styleUrls: ['./profileIcon.component.scss'],
})
export class ProfileIconComponent extends BaseComponent implements AfterViewInit, OnChanges {
    @Input() icon?: string
    @Input() color?: string
    @ViewChild('svgHost') svgHost?: ElementRef<HTMLElement>

    private renderedIcon?: string
    private viewInitialized = false

    get isHTML (): boolean {
        return this.icon?.trimStart().startsWith('<') ?? false
    }

    ngAfterViewInit (): void {
        this.viewInitialized = true
        this.renderSanitizedSVG()
    }

    ngOnChanges (): void {
        if (this.viewInitialized) {
            this.renderSanitizedSVG()
        }
    }

    private renderSanitizedSVG (): void {
        const host = this.svgHost?.nativeElement
        if (!host || this.renderedIcon === this.icon) {
            return
        }
        this.renderedIcon = this.icon
        host.textContent = ''
        if (!this.icon || !this.isHTML) {
            return
        }
        const svg = buildSanitizedSVG(this.icon)
        if (svg) {
            host.appendChild(svg.ownerDocument === document ? svg : document.importNode(svg, true))
        }
    }
}
