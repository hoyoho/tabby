import { Injectable, Inject, NgZone, EventEmitter } from '@angular/core'
import { Observable, Subject, filter } from 'rxjs'
import { HotkeyDescription, HotkeyProvider } from '../api/hotkeyProvider'
import { KeyEventData, getKeyName, Keystroke, KeyName, getKeystrokeName, metaKeyName, altKeyName } from './hotkeys.util'
import { ConfigService } from './config.service'
import { HostAppService, Platform } from '../api/hostApp'

interface PastKeystroke {
    keystroke: Keystroke
    time: number
}

const WHEEL_EVENT_INTERVAL_MS = 250
const HANDLED_EVENT_NAMES = ['keydown', 'keyup', 'wheel', 'mousedown']

@Injectable({ providedIn: 'root' })
export class HotkeysService {
    /** @hidden @deprecated */
    key = new EventEmitter<KeyboardEvent|WheelEvent|MouseEvent>()

    /** @hidden @deprecated */
    matchedHotkey = new EventEmitter<string>()

    /**
     * Fired for each recognized hotkey
     */
    get unfilteredHotkey$ (): Observable<string> { return this._hotkey }

    /**
     * Fired for each recognized hotkey
     */
    get hotkey$ (): Observable<string> {
        return this._hotkey.pipe(filter(() => {
            return document.querySelectorAll('input:focus, textarea:focus:not(.xterm-helper-textarea), [contenteditable]:not([contenteditable="false"]):focus').length === 0
        }))
    }

    /**
     * Fired for once hotkey is released
     */
    get hotkeyOff$ (): Observable<string> { return this._hotkeyOff }

    /**
     * Fired for each singular key
     */
    get key$ (): Observable<KeyName> { return this._key }

    /**
     * Fired for each key event
     */
    get keyEvent$ (): Observable<KeyboardEvent|WheelEvent|MouseEvent> { return this._keyEvent }

    /**
     * Fired for each singular key combination
     */
    get keystroke$ (): Observable<Keystroke> { return this._keystroke }

    private _hotkey = new Subject<string>()
    private _hotkeyOff = new Subject<string>()
    private _keyEvent = new Subject<KeyboardEvent|WheelEvent|MouseEvent>()
    private _key = new Subject<KeyName>()
    private _keystroke = new Subject<Keystroke>()
    private disabledLevel = 0
    private hotkeyDescriptions: HotkeyDescription[] = []

    private pressedKeys = new Set<KeyName>()
    private pressedKeyTimestamps = new Map<KeyName, number>()
    private pressedHotkey: string|null = null
    private pressedKeystroke: Keystroke|null = null
    private lastKeystrokes: PastKeystroke[] = []
    private recognitionPhase = true
    private suppressNextKeyupKeystroke = false
    private lastEventTimestamp = 0
    private lastMatchedEventTimestamp = -1
    private lastWheelTimestamp: number|null = null

    private constructor (
        private zone: NgZone,
        private config: ConfigService,
        @Inject(HotkeyProvider) private hotkeyProviders: HotkeyProvider[],
        hostApp: HostAppService,
    ) {
        this.config.ready$.toPromise().then(async () => {
            const hotkeys = await this.getHotkeyDescriptions()
            this.hotkeyDescriptions = hotkeys

            const registerEvent = (
                eventType: 'keydown'|'keyup'|'wheel'|'mousedown',
                filterEvent?: (event: KeyboardEvent|WheelEvent|MouseEvent) => boolean,
            ) => {
                document.addEventListener(eventType, event => {
                    if (filterEvent && !filterEvent(event)) {
                        return
                    }
                    this._keyEvent.next(event)
                    this.pushKeyEvent(eventType, event)
                    if (hostApp.platform === Platform.Web && (this.wasEventMatched(event) || this.matchActiveHotkey(true) !== null)) {
                        event.preventDefault()
                        event.stopPropagation()
                    }
                })
            }

            registerEvent('keydown')
            registerEvent('keyup')
            registerEvent('wheel')
            registerEvent('mousedown', event => 'button' in event && event.button === 1)
        })

        // deprecated legacy EventEmitter channels, bridged onto the Subject
        // streams for plugin compatibility
        this.hotkey$.subscribe(h => this.matchedHotkey.emit(h))
        this.keyEvent$.subscribe(h => this.key.next(h))
    }

    /**
     * Adds a new key event to the buffer
     *
     * @param eventName DOM event name
     * @param nativeEvent event object
     */
    pushKeyEvent (eventName: string, nativeEvent: KeyboardEvent|WheelEvent|MouseEvent): void {
        // Anything else (keypress, most notably) describes a keystroke this already
        // saw as a keydown, and would match - and so fire - the same hotkey again.
        if (!HANDLED_EVENT_NAMES.includes(eventName)) {
            return
        }
        if (nativeEvent.timeStamp === this.lastEventTimestamp) {
            return
        }

        nativeEvent['event'] = eventName

        const eventData = {
            ctrlKey: nativeEvent.ctrlKey,
            metaKey: nativeEvent.metaKey,
            altKey: nativeEvent.altKey,
            shiftKey: nativeEvent.shiftKey,
            code: 'code' in nativeEvent ? nativeEvent.code : '',
            key: 'key' in nativeEvent ? nativeEvent.key : '',
            deltaX: 'deltaX' in nativeEvent ? nativeEvent.deltaX : undefined,
            deltaY: 'deltaY' in nativeEvent ? nativeEvent.deltaY : undefined,
            button: 'button' in nativeEvent ? nativeEvent.button : undefined,
            eventName,
            time: nativeEvent.timeStamp,
            registrationTime: performance.now(),
        }

        for (const [key, time] of this.pressedKeyTimestamps.entries()) {
            if (time < performance.now() - 2000) {
                this.removePressedKey(key)
            }
        }

        const keyName = getKeyName(eventData)

        // During hotkey recording, ignore additional wheel events for a short interval
        if (eventName === 'wheel' && !this.isEnabled()) {
            if (this.lastWheelTimestamp !== null && nativeEvent.timeStamp - this.lastWheelTimestamp < WHEEL_EVENT_INTERVAL_MS) {
                return
            }
            this.lastWheelTimestamp = nativeEvent.timeStamp
        }

        if (eventName === 'keydown') {
            this.addPressedKey(keyName, eventData)
            this.recognitionPhase = true
            if (!(nativeEvent as KeyboardEvent).repeat) {
                this.suppressNextKeyupKeystroke = false
            }
            this.updateModifiers(eventData)
        }
        if (eventName === 'keyup') {
            const shouldSuppressKeystroke = this.suppressNextKeyupKeystroke
            this.suppressNextKeyupKeystroke = false
            const keystroke = getKeystrokeName([...this.pressedKeys])
            if (!shouldSuppressKeystroke && keystroke && this.recognitionPhase) {
                this._keystroke.next(keystroke)
                this.recordKeystroke(keystroke)
                this.recognitionPhase = false
            }
            this.pressedKeys.clear()
            this.pressedKeyTimestamps.clear()
            this.removePressedKey(keyName)
        }
        if (eventName === 'wheel' || eventName === 'mousedown') {
            this.updateModifiers(eventData)
            this.addPressedKey(keyName, eventData)
            const keystroke = getKeystrokeName([...this.pressedKeys])
            this._keystroke.next(keystroke)
            this.pressedKeystroke = keystroke
            this.recognitionPhase = true
            this.suppressNextKeyupKeystroke = true
        }

        if (this.pressedKeys.size) {
            this.pressedKeystroke = getKeystrokeName([...this.pressedKeys])
        } else {
            this.pressedKeystroke = null
        }

        // Capture partial/full match BEFORE matchActiveHotkey() clears chords
        // or macOS Cmd+<key> synthesizes a recursive keyup that clears state.
        if (this.matchActiveHotkey(true) !== null) {
            this.lastMatchedEventTimestamp = nativeEvent.timeStamp
        }

        const matched = this.matchActiveHotkey()
        this.zone.run(() => {
            if (matched) {
                if (this.recognitionPhase) {
                    this.emitHotkeyOn(matched)
                    if (eventName === 'wheel' || eventName === 'mousedown') {
                        this.emitHotkeyOff(matched)
                    }
                }
            } else if (this.pressedHotkey) {
                this.emitHotkeyOff(this.pressedHotkey)
            }
        })

        this.zone.run(() => {
            this._key.next(getKeyName(eventData))
        })

        if (process.platform === 'darwin' && eventData.metaKey && eventName === 'keydown' && !['Ctrl', 'Shift', altKeyName, metaKeyName, 'Enter'].includes(keyName)) {
            // macOS will swallow non-modified keyups if Cmd is held down
            this.pushKeyEvent('keyup', nativeEvent)
        }

        if (eventName === 'wheel' || eventName === 'mousedown') {
            if (!matched && this.pressedKeystroke) {
                this.recordKeystroke(this.pressedKeystroke)
            }
            this.recognitionPhase = false
            this.pressedKeys.clear()
            this.pressedKeyTimestamps.clear()
            this.pressedKeystroke = null
        }

        this.lastEventTimestamp = nativeEvent.timeStamp
    }

    private pruneLastKeystrokes (): void {
        const cutoff = performance.now() - 5000
        if (this.lastKeystrokes.length) {
            this.lastKeystrokes = this.lastKeystrokes.filter(x => x.time >= cutoff)
            if (this.lastKeystrokes.length > 20) {
                this.lastKeystrokes = this.lastKeystrokes.slice(-20)
            }
        }
    }

    private recordKeystroke (keystroke: string): void {
        this.pruneLastKeystrokes()
        this.lastKeystrokes.push({
            keystroke,
            time: performance.now(),
        })
    }

    wasEventMatched (nativeEvent: Pick<Event, 'timeStamp'>): boolean {
        return nativeEvent.timeStamp !== 0 && nativeEvent.timeStamp === this.lastMatchedEventTimestamp
    }

    getCurrentKeystrokes (): Keystroke[] {
        if (!this.pressedKeystroke) {
            return []
        }
        this.pruneLastKeystrokes()
        return [...this.lastKeystrokes.map(x => x.keystroke), this.pressedKeystroke]
    }

    matchActiveHotkey (partial = false): string|null {
        if (!this.isEnabled() || !this.pressedKeystroke) {
            return null
        }
        const matches: {
            id: string,
            sequence: string[],
        }[] = []

        const currentSequence = this.getCurrentKeystrokes()

        const currentLower = currentSequence.map(x => x.toLowerCase())

        const config = this.getHotkeysConfig()
        for (const id in config) {
            for (const sequence of config[id]) {
                if (!sequence.length) {
                    continue
                }
                const seqLower = sequence.map(x => x.toLowerCase())
                if (this.sequenceMatches(currentLower, seqLower, partial)) {
                    matches.push({ id, sequence })
                }
            }
        }

        matches.sort((a, b) => b.sequence.length - a.sequence.length)
        if (!matches.length) {
            return null
        }
        if (!partial && matches[0].sequence.length > 1) {
            this.clearCurrentKeystrokes()
        }
        return matches[0].id
    }

    private sequenceMatches (currentLower: string[], seqLower: string[], partial: boolean): boolean {
        if (!partial) {
            if (currentLower.length < seqLower.length) {
                return false
            }
            const offset = currentLower.length - seqLower.length
            return seqLower.every((item, i) => currentLower[offset + i] === item)
        }
        // Match either a complete chord suffix or a contiguous prefix of this
        // chord ending at the current keystroke.
        const maxLen = Math.min(currentLower.length, seqLower.length)
        for (let len = maxLen; len >= 1; len--) {
            const offset = currentLower.length - len
            let ok = true
            for (let i = 0; i < len; i++) {
                if (currentLower[offset + i] !== seqLower[i]) {
                    ok = false
                    break
                }
            }
            if (ok) {
                return true
            }
        }
        return false
    }

    clearCurrentKeystrokes (): void {
        this.lastKeystrokes = []
        this.pressedKeys.clear()
        this.pressedKeyTimestamps.clear()
        this.pressedKeystroke = null
        this.pressedHotkey = null
    }

    getHotkeyDescription (id: string): HotkeyDescription {
        return this.hotkeyDescriptions.filter((x) => x.id === id)[0]
    }

    enable (): void {
        this.disabledLevel = Math.max(0, this.disabledLevel - 1)
    }

    disable (): void {
        this.disabledLevel++
    }

    isEnabled (): boolean {
        return this.disabledLevel === 0
    }

    async getHotkeyDescriptions (): Promise<HotkeyDescription[]> {
        return (
            await Promise.all(
                this.config.enabledServices(this.hotkeyProviders)
                    .map(async x => x.provide()),
            )
        ).reduce((a, b) => a.concat(b), [])
    }

    private updateModifiers (event: KeyEventData) {
        for (const [prop, key] of Object.entries({
            ctrlKey: 'Ctrl',
            metaKey: metaKeyName,
            altKey: altKeyName,
            shiftKey: 'Shift',
        })) {
            if (!event[prop] && this.pressedKeys.has(key)) {
                this.removePressedKey(key)
            }
            if (event[prop] && !this.pressedKeys.has(key)) {
                this.addPressedKey(key, event)
            }
        }
    }

    private emitHotkeyOn (hotkey: string) {
        if (this.pressedHotkey) {
            if (this.pressedHotkey !== hotkey) {
                this.emitHotkeyOff(this.pressedHotkey)
            }
        }
        console.debug('Matched hotkey', hotkey)
        this._hotkey.next(hotkey)
        this.pressedHotkey = hotkey
        this.recognitionPhase = false
    }

    private emitHotkeyOff (hotkey: string) {
        console.debug('Unmatched hotkey', hotkey)
        this._hotkeyOff.next(hotkey)
        this.pressedHotkey = null
    }

    private getHotkeysConfig () {
        return this.getHotkeysConfigRecursive(this.config.store.hotkeys)
    }

    private getHotkeysConfigRecursive (branch: any) {
        const keys = {}
        for (const key in branch) {
            let value = branch[key]
            if (value instanceof Object && !(value instanceof Array)) {
                const subkeys = this.getHotkeysConfigRecursive(value)
                for (const subkey in subkeys) {
                    keys[key + '.' + subkey] = subkeys[subkey]
                }
            } else {
                if (typeof value === 'string') {
                    value = [value]
                }
                if (!(value instanceof Array)) {
                    continue
                }
                if (value.length > 0) {
                    value = value.map((item: string | string[]) => typeof item === 'string' ? [item] : item)
                    keys[key] = value
                }
            }
        }
        return keys
    }

    private addPressedKey (keyName: KeyName, eventData: KeyEventData) {
        this.pressedKeys.add(keyName)
        this.pressedKeyTimestamps.set(keyName, eventData.registrationTime)
    }

    private removePressedKey (key: KeyName) {
        this.pressedKeys.delete(key)
        this.pressedKeyTimestamps.delete(key)
    }
}
