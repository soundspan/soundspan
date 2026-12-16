import {
    useEffect,
    useRef,
    useState,
    type PointerEvent,
    type MouseEvent as ReactMouseEvent,
} from "react";

type Visibility = "closed" | "hover" | "leaving" | "pinned";

function useDismissStreamInfo(
    open: boolean,
    setMode: (value: Visibility) => void,
) {
    const root = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const close = () => {
        setMode("closed");
        trigger.current?.focus();
    };
    useEffect(() => {
        if (!open) return;
        const outside = (event: Event) => {
            if (!(event.target instanceof Node)) return;
            if (!root.current?.contains(event.target)) setMode("closed");
            else if (
                event.type === "focusin" &&
                event.target !== trigger.current
            )
                setMode("pinned");
        };
        const escape = (event: KeyboardEvent) => {
            if (
                event.key !== "Escape" ||
                event.defaultPrevented ||
                event.isComposing
            )
                return;
            if (root.current?.contains(document.activeElement)) {
                event.preventDefault();
                trigger.current?.focus();
            }
            setMode("closed");
        };
        document.addEventListener("pointerdown", outside);
        document.addEventListener("focusin", outside);
        // Consume a focused Escape before the overlay handles document shortcuts.
        document.addEventListener("keydown", escape, true);
        return () => {
            document.removeEventListener("pointerdown", outside);
            document.removeEventListener("focusin", outside);
            document.removeEventListener("keydown", escape, true);
        };
    }, [open, setMode]);
    return { root, trigger, close };
}

/** Keep mouse previews open across the gap. Explicit activation stays open until dismissal. */
export function useStreamInfo() {
    const [mode, setMode] = useState<Visibility>("closed");
    const open = mode !== "closed";
    const controls = useDismissStreamInfo(open, setMode);
    useEffect(() => {
        if (mode !== "leaving") return;
        const timer = setTimeout(() => setMode("closed"), 150);
        return () => clearTimeout(timer);
    }, [mode]);
    const enter = (event: PointerEvent) => {
        if (event.pointerType === "mouse" && mode !== "pinned")
            setMode("hover");
    };
    const leave = () => {
        if (mode === "hover") setMode("leaving");
    };
    const toggle = (event: ReactMouseEvent) => {
        const expanded = mode === "pinned" || (open && event.detail === 0);
        setMode(expanded ? "closed" : "pinned");
    };
    return { ...controls, open, enter, leave, toggle };
}
