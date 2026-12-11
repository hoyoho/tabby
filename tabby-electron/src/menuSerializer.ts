export interface SerializableMenuItem {
    label?: string
    sublabel?: string
    toolTip?: string
    type?: 'normal'|'separator'|'submenu'|'checkbox'|'radio'
    role?: string
    accelerator?: string
    enabled?: boolean
    visible?: boolean
    checked?: boolean
    id?: string
    click?: () => void
    submenu?: SerializableMenuItem[]
}

export interface SerializedMenuItem {
    label?: string
    sublabel?: string
    toolTip?: string
    type?: 'normal'|'separator'|'submenu'|'checkbox'|'radio'
    role?: string
    accelerator?: string
    enabled?: boolean
    visible?: boolean
    checked?: boolean
    id?: string
    clickId?: string
    submenu?: SerializedMenuItem[]
}

/**
 * Strips `click` handlers from a menu template so it can cross Electron IPC
 * via structured clone, registering each handler under a generated `clickId`.
 */
export function serializeMenuTemplate (
    items: SerializableMenuItem[],
    registerClick: (handler: () => void) => string,
): SerializedMenuItem[] {
    return items.map(item => {
        const { click, submenu, ...rest } = item
        const serialized: SerializedMenuItem = { ...rest }
        if (typeof click === 'function') {
            serialized.clickId = registerClick(click)
        }
        if (Array.isArray(submenu)) {
            serialized.submenu = serializeMenuTemplate(submenu, registerClick)
        }
        return serialized
    })
}
