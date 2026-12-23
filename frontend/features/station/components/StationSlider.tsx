import { useId } from "react";

interface StationSliderProps {
    label: string;
    lowLabel: string;
    highLabel: string;
    /** Position from 0 at the low end to 100 at the high end. */
    value: number;
    /** Spoken and visible description of the position. */
    valueText: string;
    onChange: (value: number) => void;
}

/** A labelled slider whose ends are named in text. */
export function StationSlider({
    label,
    lowLabel,
    highLabel,
    value,
    valueText,
    onChange,
}: StationSliderProps) {
    const id = useId();
    return (
        <div>
            <div className="flex items-center justify-between gap-3 text-sm">
                <label htmlFor={id} className="font-medium text-white">
                    {label}
                </label>
                <span className="text-white/60">{valueText}</span>
            </div>
            <input
                id={id}
                type="range"
                min={0}
                max={100}
                step={10}
                value={value}
                aria-valuetext={valueText}
                onChange={(event) => onChange(Number(event.target.value))}
                className="h-10 w-full cursor-pointer rounded-md border border-transparent bg-transparent accent-brand focus-visible:border-brand focus-visible:outline-none"
            />
            <div className="flex justify-between text-xs text-white/60">
                <span>{lowLabel}</span>
                <span>{highLabel}</span>
            </div>
        </div>
    );
}
