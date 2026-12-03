/**
 * Whether to arm the "swallow the next full-screen clear" workaround.
 *
 * The workaround exists for exactly one situation: a newly spawned Windows
 * ConPTY starts by clearing the screen, which would wipe the scrollback just
 * restored into a fresh frontend. Arming it anywhere else is harmful, because
 * the flag waits for a clear that never comes and then eats the first `clear`
 * the user runs:
 *
 * - SSH, telnet and serial sessions never send that startup clear;
 * - a live local PTY moved or reattached from another window (`isLiveTransfer`)
 *   is already running, so it sends no startup clear either.
 *
 * Kept out of the component so the rule is unit-testable without Angular.
 */
export function shouldArmClearSuppression (
    isWindows: boolean,
    profileType: string,
    isLiveTransfer: boolean,
): boolean {
    return isWindows && profileType === 'local' && !isLiveTransfer
}
