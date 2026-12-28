import { Injectable } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { HostAppService } from './api/hostApp'
import { CLIHandler, CLIEvent } from './api/cli'
import { HostWindowService } from './api/hostWindow'
import { PlatformService } from './api/platform'
import { QuickConnectProfileProvider } from './api/profileProvider'
import { ProfilesService } from './services/profiles.service'

@Injectable()
export class ProfileCLIHandler extends CLIHandler {
    firstMatchOnly = true
    priority = 0

    constructor (
        private profiles: ProfilesService,
        private hostWindow: HostWindowService,
        private platform: PlatformService,
        private translate: TranslateService,
    ) {
        super()
    }

    async handle (event: CLIEvent): Promise<boolean> {
        const op = event.argv._[0]

        if (op === 'profile') {
            await this.handleOpenProfile(event.argv.profileName!, !!event.argv.fromURL)
            return true
        }
        if (op === 'recent') {
            await this.handleOpenRecentProfile((event.argv.profileNumber ?? event.argv.index)!, !!event.argv.fromURL)
            return true
        }
        if (op === 'quickConnect') {
            await this.handleOpenQuickConnect(event.argv.providerId!, event.argv.query!, !!event.argv.fromURL)
            return true
        }
        return false
    }

    private async confirmAdminProfileIfNeeded (profile: { name: string, options?: { runAsAdministrator?: boolean } }, fromURL: boolean): Promise<boolean> {
        if (!fromURL || !profile.options?.runAsAdministrator) {
            return true
        }
        return (await this.platform.showMessageBox({
            type: 'warning',
            message: this.translate.instant('Open administrator profile "{name}"?', { name: profile.name }),
            buttons: [
                this.translate.instant('Open'),
                this.translate.instant('Cancel'),
            ],
            defaultId: 1,
            cancelId: 1,
        })).response === 0
    }

    private async handleOpenProfile (profileName: string, fromURL: boolean) {
        if (!profileName) {
            return
        }
        const profile = (await this.profiles.getProfiles()).find(x => x.name === profileName)
        if (!profile) {
            console.error('Requested profile', profileName, 'not found')
            return
        }
        if (!await this.confirmAdminProfileIfNeeded(profile, fromURL)) {
            return
        }
        this.profiles.openNewTabForProfile(profile)
        this.hostWindow.bringToFront()
    }

    private async handleOpenRecentProfile (profileNumber: number, fromURL: boolean) {
        const profiles = this.profiles.getRecentProfiles()
        if (!Number.isInteger(profileNumber) || profileNumber < 0 || profileNumber >= profiles.length) {
            return
        }
        const profile = profiles[profileNumber]
        if (!await this.confirmAdminProfileIfNeeded(profile, fromURL)) {
            return
        }
        this.profiles.openNewTabForProfile(profile)
        this.hostWindow.bringToFront()
    }

    private async handleOpenQuickConnect (providerId: string, query: string, fromURL: boolean) {
        if (!providerId || !query) {
            return
        }
        const quickConnectProviders = this.profiles.getProviders()
            .filter((x): x is QuickConnectProfileProvider<any> => x instanceof QuickConnectProfileProvider)
        const provider = quickConnectProviders.find(x => x.id === providerId)
        if (!provider) {
            const available = quickConnectProviders.map(x => x.id).join(', ')
            console.error(`Requested provider "${providerId}" not found. Available providers: ${available}`)
            return
        }
        if (fromURL) {
            if ((await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant('Connect to "{query}" ({provider})?', { query, provider: provider.name || providerId }),
                buttons: [
                    this.translate.instant('Connect'),
                    this.translate.instant('Cancel'),
                ],
                defaultId: 1,
                cancelId: 1,
            })).response !== 0) {
                return
            }
        }
        const profile = provider.quickConnect(query)
        if (!profile) {
            console.error(`Could not parse quick connect query "${query}"`)
            return
        }
        this.profiles.openNewTabForProfile(profile)
        this.hostWindow.bringToFront()
    }
}

@Injectable()
export class LastCLIHandler extends CLIHandler {
    firstMatchOnly = true
    priority = -999

    constructor (private hostApp: HostAppService) {
        super()
    }

    async handle (event: CLIEvent): Promise<boolean> {
        if (event.secondInstance) {
            this.hostApp.newWindow()
            return true
        }
        return false
    }
}
