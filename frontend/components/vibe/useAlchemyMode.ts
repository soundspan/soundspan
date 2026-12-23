"use client";

/** Async blend data and derived view for alchemy mode. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api";
import type { MapTrack } from "./types";
import { annotateOnMap, waypointToTrack } from "./journeyTracks";
import type { VibeListItem, VibeResultRow } from "./vibeListItem";
import {
    blendBlocker,
    blendErrorMessage,
    buildBlendRequest,
    directionsApplied,
    DIRECTIONS_IGNORED_ERROR,
    ingredientTitle,
} from "./alchemyBlend";
import {
    vibeModeReducer,
    type ModeAction,
    type ModeState,
    type SeedPolarity,
} from "./vibeModeMachine";
import type { VibeControls } from "./useVibeMode";

const BLEND_LIMIT = 20;

export interface AlchemyIngredientView {
    id: string;
    title: string;
    artist: string;
    weight: number;
    polarity: SeedPolarity;
    onMap: boolean;
}

export interface AlchemyView {
    ingredients: AlchemyIngredientView[];
    results: VibeListItem[];
    loading: boolean;
    error: string | null;
    /** A blend finished for the current ingredients, with or without results. */
    hasBlended: boolean;
    /** What the ingredient list still needs before it can blend, or null. */
    blendBlocker: string | null;
    quantiles: readonly number[] | null;
    remove: (id: string) => void;
    setWeight: (id: string, weight: number) => void;
    setPolarity: (id: string, polarity: SeedPolarity) => void;
    blend: () => void;
    play: () => void;
    clear: () => void;
}

export interface UseAlchemyModeArgs {
    state: ModeState;
    dispatch: (action: ModeAction) => void;
    trackById: ReadonlyMap<string, MapTrack>;
    controls: VibeControls;
    quantiles: readonly number[] | null;
    exitToExplore: () => void;
}

export interface UseAlchemyMode {
    alchemy: AlchemyView | null;
    addIngredient: (id: string) => void;
    highlightIds: ReadonlySet<string> | null;
}

function useBlendRequest(
    state: ModeState,
    trackById: ReadonlyMap<string, MapTrack>,
) {
    const [rows, setRows] = useState<VibeResultRow[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const generation = useRef(0);
    const invalidate = useCallback(() => {
        generation.current++;
        setRows(null);
        setError(null);
        setLoading(false);
    }, []);
    const inAlchemy = state.mode === "alchemy";
    useEffect(() => {
        if (!inAlchemy) {
            invalidate();
        }
    }, [inAlchemy, invalidate]);
    const run = useCallback(() => {
        if (state.mode !== "alchemy" || blendBlocker(state.ingredients)) return;
        const { trackIds, weights, directions } = buildBlendRequest(
            state.ingredients,
        );
        const request = ++generation.current;
        setLoading(true);
        setError(null);
        setRows(null);
        api.vibeAlchemy(trackIds, weights, BLEND_LIMIT, directions)
            .then((response) => {
                if (request !== generation.current) return;
                if (directionsApplied(directions, response.directions))
                    setRows(response.tracks);
                else setError(DIRECTIONS_IGNORED_ERROR);
            })
            .catch((failure: unknown) => {
                if (request === generation.current)
                    setError(blendErrorMessage(failure, trackById));
            })
            .finally(() => {
                if (request === generation.current) setLoading(false);
            });
    }, [state, trackById]);
    return { rows, loading, error, invalidate, run };
}

function ingredientViews(
    state: ModeState,
    trackById: ReadonlyMap<string, MapTrack>,
): AlchemyIngredientView[] {
    if (state.mode !== "alchemy") return [];
    return state.ingredients.map((ingredient) => {
        const track = trackById.get(ingredient.id);
        return {
            id: ingredient.id,
            title: ingredientTitle(ingredient.id, trackById),
            artist: track?.artist ?? "",
            weight: ingredient.weight,
            polarity: ingredient.polarity,
            onMap: !!track,
        };
    });
}

/**
 * Ingredient edits. An edit retires the blend it no longer describes. An edit
 * that changes nothing, such as adding a track twice, keeps the results.
 */
function useIngredientActions(
    { state, dispatch }: UseAlchemyModeArgs,
    invalidate: () => void,
) {
    const edit = useCallback(
        (action: ModeAction) => {
            dispatch(action);
            if (vibeModeReducer(state, action) !== state) invalidate();
        },
        [state, dispatch, invalidate],
    );
    const addIngredient = useCallback(
        (id: string) => edit({ type: "ADD_ALCHEMY", id }),
        [edit],
    );
    const remove = (id: string) => edit({ type: "REMOVE_ALCHEMY", id });
    const setWeight = (id: string, weight: number) =>
        edit({ type: "SET_WEIGHT", id, weight });
    const setPolarity = (id: string, polarity: SeedPolarity) =>
        edit({ type: "SET_POLARITY", id, polarity });
    return { addIngredient, remove, setWeight, setPolarity };
}

/** Derive the alchemy tray and its result highlight set. */
export function useAlchemyMode(args: UseAlchemyModeArgs): UseAlchemyMode {
    const blend = useBlendRequest(args.state, args.trackById);
    const { addIngredient, ...edits } = useIngredientActions(
        args,
        blend.invalidate,
    );
    const play = useCallback(() => {
        if (blend.rows?.length) {
            args.controls.playTracks(blend.rows.map(waypointToTrack), 0, true);
        }
    }, [blend.rows, args.controls]);
    const results = useMemo(
        () => annotateOnMap(blend.rows ?? [], args.trackById),
        [blend.rows, args.trackById],
    );
    const resultIds = useMemo(
        () => new Set((blend.rows ?? []).map((track) => track.id)),
        [blend.rows],
    );
    const alchemy =
        args.state.mode === "alchemy"
            ? {
                  ingredients: ingredientViews(args.state, args.trackById),
                  results,
                  loading: blend.loading,
                  error: blend.error,
                  hasBlended: blend.rows !== null,
                  blendBlocker: blendBlocker(args.state.ingredients),
                  quantiles: args.quantiles,
                  ...edits,
                  blend: blend.run,
                  play,
                  clear: args.exitToExplore,
              }
            : null;
    return {
        alchemy,
        addIngredient,
        highlightIds:
            args.state.mode === "alchemy" && resultIds.size ? resultIds : null,
    };
}
