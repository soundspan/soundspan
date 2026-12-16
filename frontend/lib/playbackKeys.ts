/** Leave editing, focused controls and shortcuts consumed by other handlers alone. */
export function isReservedPlaybackKey(event: KeyboardEvent) {
    if (
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
    )
        return true;

    const target = event.target;
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLElement && target.isContentEditable) return true;
    if (
        target.closest(
            'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]',
        )
    )
        return true;
    if (event.key !== "Escape" && target.closest('[role="slider"]'))
        return true;
    return (
        event.key === " " &&
        !!target.closest(
            'button, summary, [role="button"], [role="checkbox"], [role="switch"], [role="radio"], [role="menuitem"], [role="tab"]',
        )
    );
}
