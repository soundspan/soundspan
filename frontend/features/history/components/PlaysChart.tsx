"use client";

import { useState } from "react";
import {
    barPercent,
    countLabel,
    peakDatum,
    type ChartDatum,
} from "../statisticsViewModel";

/** More columns than this need narrower gaps to fit 90 days on a phone. */
const DENSE_COLUMN_COUNT = 45;

interface ChartTableProps {
    caption: string;
    labelHeading: string;
    data: readonly ChartDatum[];
}

/** The same numbers as text, for anyone the drawing does not serve. */
function ChartTable({ caption, labelHeading, data }: ChartTableProps) {
    return (
        <details className="mt-3 text-sm text-gray-300">
            <summary className="flex min-h-10 cursor-pointer items-center text-gray-400 hover:text-white">
                Show as table
            </summary>
            <div className="max-h-80 overflow-y-auto">
                <table className="w-full text-left">
                    <caption className="sr-only">{caption}</caption>
                    <thead>
                        <tr className="border-b border-line text-gray-400">
                            <th scope="col" className="py-2 font-medium">
                                {labelHeading}
                            </th>
                            <th
                                scope="col"
                                className="py-2 text-right font-medium"
                            >
                                Plays
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {data.map(({ key, label, value }) => (
                            <tr key={key} className="border-b border-line">
                                <th scope="row" className="py-2 font-normal">
                                    {label}
                                </th>
                                <td className="py-2 text-right tabular-nums">
                                    {value.toLocaleString()}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </details>
    );
}

interface TrendChartProps {
    title: string;
    unit: "day" | "month";
    data: readonly ChartDatum[];
}

/** Plays over time as columns on a zero baseline. */
export function TrendChart({ title, unit, data }: TrendChartProps) {
    const [active, setActive] = useState<ChartDatum | null>(null);
    const peak = peakDatum(data);
    const max = peak?.value ?? 0;
    const shown = active ?? peak;
    return (
        <figure>
            <figcaption className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-sm font-medium text-white">{title}</span>
                {shown && (
                    <span className="text-sm text-gray-400">
                        {active ? "" : "Most: "}
                        {shown.label}, {countLabel(shown.value, "play")}
                    </span>
                )}
            </figcaption>
            <div aria-hidden="true" className="overflow-x-auto">
                <div className="w-max min-w-full">
                    <div
                        className={`flex h-40 items-end border-b border-line-muted ${data.length > DENSE_COLUMN_COUNT ? "gap-px" : "gap-0.5"}`}
                        onPointerLeave={() => setActive(null)}
                    >
                        {data.map((datum) => (
                            <div
                                key={datum.key}
                                data-chart-column={datum.key}
                                className="flex h-full min-w-0.5 flex-1 items-end justify-center hover:bg-white/5"
                                onPointerEnter={() => setActive(datum)}
                            >
                                <div
                                    className="w-full max-w-6 rounded-t bg-brand"
                                    style={{
                                        height: `${barPercent(datum.value, max)}%`,
                                    }}
                                />
                            </div>
                        ))}
                    </div>
                    <div className="mt-1 flex justify-between text-xs text-gray-400">
                        <span>{data[0]?.label}</span>
                        {data.length > 1 && <span>{data.at(-1)?.label}</span>}
                    </div>
                </div>
            </div>
            <ChartTable
                caption={title}
                labelHeading={unit === "day" ? "Day" : "Month"}
                data={data}
            />
        </figure>
    );
}

interface BreakdownChartProps {
    title: string;
    data: readonly ChartDatum[];
}

/** Plays per category. Every bar carries its name and number as text. */
export function BreakdownChart({ title, data }: BreakdownChartProps) {
    const max = peakDatum(data)?.value ?? 0;
    return (
        <ul aria-label={title} className="space-y-3">
            {data.map(({ key, label, value }) => (
                <li key={key}>
                    <div className="flex justify-between gap-4 text-sm">
                        <span className="text-gray-300">{label}</span>
                        <span className="tabular-nums text-white">
                            {countLabel(value, "play")}
                        </span>
                    </div>
                    <div
                        aria-hidden="true"
                        className="mt-1 h-2 rounded-r bg-brand"
                        style={{ width: `${barPercent(value, max)}%` }}
                    />
                </li>
            ))}
        </ul>
    );
}
