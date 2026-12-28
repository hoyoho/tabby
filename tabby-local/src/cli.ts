import * as path from 'path'
import * as fs from 'mz/fs'
import { Injectable } from '@angular/core'
import { CLIHandler, CLIEvent, HostWindowService, ProfilesService, NotificationsService, PlatformService, TranslateService, PartialProfile } from 'tabby-core'
import { TerminalService } from './services/terminal.service'
import { LocalProfile } from './api'
import { LocalProfilesService } from './profiles'

const UNC_PATH_RE = /^[\\/]{2}/

@Injectable()
export class TerminalCLIHandler extends CLIHandler {
    firstMatchOnly = true
    priority = 0

    constructor (
        private hostWindow: HostWindowService,
        private terminal: TerminalService,
        private profiles: ProfilesService,
        private localProfiles: LocalProfilesService,
        private platform: PlatformService,
        private translate: TranslateService,
    ) {
        super()
    }

    async handle (event: CLIEvent): Promise<boolean> {
        const op = event.argv._[0]

        if (op === 'open') {
            const rawDir = event.argv.directory
            if (!rawDir) {
                return true
            }
            if (event.argv.fromURL && UNC_PATH_RE.test(rawDir.trim())) {
                console.warn('Refusing to open UNC directory from external tabby:// URL')
                return true
            }
            const resolvedDir = path.resolve(event.cwd, rawDir)
            if (event.argv.fromURL && UNC_PATH_RE.test(resolvedDir)) {
                console.warn('Refusing to open UNC directory from external tabby:// URL')
                return true
            }
            await this.handleOpenDirectory(resolvedDir, event.argv.profile, event.argv.admin, !!event.argv.fromURL)
        } else if (op === 'run') {
            await this.handleRunCommand(event.argv.command!)
        } else {
            return false
        }

        return true
    }

    private async handleOpenDirectory (directory: string, profileName?: string, admin?: boolean, fromURL = false) {
        if (directory.length > 1 && (directory.endsWith('/') || directory.endsWith('\\'))) {
            directory = directory.substring(0, directory.length - 1)
        }
        if (!await fs.exists(directory)) {
            return
        }
        if (!(await fs.stat(directory)).isDirectory()) {
            return
        }

        let profile: PartialProfile<LocalProfile>|null = null
        if (profileName) {
            profile = (await this.profiles.getProfiles()).find(x =>
                x.type === 'local' && (x.id === profileName || x.id === `local:${profileName}` || x.name === profileName),
            ) as PartialProfile<LocalProfile>|null ?? null
            profile ??= await this.localProfiles.getLocalProfileByShellId(profileName)
        }
        if (!profile) {
            profile = await this.terminal.getDefaultProfile()
        }
        if (admin) {
            profile = {
                ...profile,
                options: {
                    ...profile.options,
                    runAsAdministrator: true,
                },
            }
        }
        if (fromURL && profile.options?.runAsAdministrator) {
            if ((await this.platform.showMessageBox({
                type: 'warning',
                message: this.translate.instant('Open administrator profile "{name}"?', { name: profile.name }),
                buttons: [
                    this.translate.instant('Open'),
                    this.translate.instant('Cancel'),
                ],
                defaultId: 1,
                cancelId: 1,
            })).response !== 0) {
                return
            }
        }
        this.terminal.openTab(profile, directory)
        this.hostWindow.bringToFront()
    }

    private async handleRunCommand (command: string[]) {
        if (!Array.isArray(command) || !command.length) {
            return
        }
        if ((await this.platform.showMessageBox({
            type: 'warning',
            message: this.translate.instant(`Run "{command}"?`, { command: command.join(' ') }),
            buttons: [
                this.translate.instant('Run'),
                this.translate.instant('Cancel'),
            ],
            defaultId: 1,
            cancelId: 1,
        })).response !== 0) {
            return
        }

        this.terminal.openTab({
            type: 'local',
            name: '',
            options: {
                command: command[0],
                args: command.slice(1),
            },
        }, null, true)
        this.hostWindow.bringToFront()
    }
}


@Injectable()
export class OpenPathCLIHandler extends CLIHandler {
    firstMatchOnly = true
    priority = -100

    constructor (
        private terminal: TerminalService,
        private profiles: ProfilesService,
        private hostWindow: HostWindowService,
        private notifications: NotificationsService,
        private translate: TranslateService,
    ) {
        super()
    }

    async handle (event: CLIEvent): Promise<boolean> {
        const op = event.argv._[0]
        const opAsPath = op ? path.resolve(event.cwd, op) : null

        const profile = await this.terminal.getDefaultProfile()

        if (opAsPath && await fs.exists(opAsPath) && (await fs.lstat(opAsPath)).isDirectory()) {
            this.terminal.openTab(profile, opAsPath)
            this.hostWindow.bringToFront()
            return true
        }

        const cloneWithScript = (base: PartialProfile<LocalProfile>, scriptPath: string): PartialProfile<LocalProfile> => {
            const existingArgs = base.options?.args ?? []
            return {
                ...base,
                options: {
                    ...base.options,
                    pauseAfterExit: true,
                    args: [...existingArgs, scriptPath],
                },
            }
        }

        if (opAsPath && await fs.exists(opAsPath)) {
            const lowerPath = opAsPath.toLowerCase()
            if (lowerPath.endsWith('.sh') || lowerPath.endsWith('.command')) {
                this.terminal.openTab(cloneWithScript(profile, opAsPath))
                this.hostWindow.bringToFront()
                return true
            } else if (lowerPath.endsWith('.bat')) {
                const cmdProfile = (await this.profiles.getProfiles()).find(x => x.id === 'local:cmd' || x.id === 'cmd') as PartialProfile<LocalProfile>|undefined
                if (cmdProfile) {
                    this.terminal.openTab(cloneWithScript(cmdProfile, opAsPath))
                    this.hostWindow.bringToFront()
                    return true
                }
            } else if (lowerPath.endsWith('.ps1')) {
                const psProfile = (await this.profiles.getProfiles()).find(x => x.id === 'local:powershell' || x.id === 'powershell') as PartialProfile<LocalProfile>|undefined
                if (psProfile) {
                    this.terminal.openTab(cloneWithScript(psProfile, opAsPath))
                    this.hostWindow.bringToFront()
                    return true
                }
            } else {
                this.notifications.error(this.translate.instant('Cannot handle scripts of this type'))
            }
        }

        return false
    }
}
