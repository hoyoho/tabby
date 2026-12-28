import { Component } from '@angular/core'
import { DomSanitizer, SafeHtml } from '@angular/platform-browser'
import { HomeBaseService } from '../services/homeBase.service'
import { Action, ActionSurface } from '../api/action'
import { ActionRegistry } from '../services/action.service'
import { sanitizeIconHTML } from './profileIcon.component'

/** @hidden */
@Component({
    selector: 'start-page',
    templateUrl: './startPage.component.pug',
    styleUrls: ['./startPage.component.scss'],
})
export class StartPageComponent {
    actions: Action[] = []
    private sanitizedIconCache = new Map<string, SafeHtml>()

    constructor (
        private domSanitizer: DomSanitizer,
        public homeBase: HomeBaseService,
        actions: ActionRegistry,
    ) {
        actions.getAsync(ActionSurface.StartPage).then(a => {
            this.actions = a
        })
    }

    sanitizeIcon (icon?: string): SafeHtml {
        const key = icon ?? ''
        let cached = this.sanitizedIconCache.get(key)
        if (cached === undefined) {
            cached = this.domSanitizer.bypassSecurityTrustHtml(key ? sanitizeIconHTML(key) : '')
            this.sanitizedIconCache.set(key, cached)
        }
        return cached
    }

    runAction (action: Action): void {
        action.run({})
    }

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
    buttonsTrackBy (_, action: Action): any {
        return action.label + (action.icon ?? '')
    }
}
