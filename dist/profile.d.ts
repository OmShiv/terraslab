import { TerrainEngine } from "./wasm.js";
export interface ProfileSliceSpec {
    u0: number;
    v0: number;
    u1: number;
    v1: number;
    label: string;
}
export interface ProfileTheme {
    fontUi?: string;
    fontMono?: string;
    seaLineColor?: string;
    peakStrokeColor?: string;
    trenchStrokeColor?: string;
    peakDotColor?: string;
    trenchDotColor?: string;
}
/**
 * Standalone high-DPI HTML5 Canvas cross-section profile widget powered by
 * `TerrainEngine.extractBandEnvelope`, displaying tallest peaks, translucent ocean
 * fill, and deepest seabed/trench silhouettes across any geographic region.
 */
export declare class ElevationProfileCanvas {
    private canvas;
    private ctx;
    private engine;
    private theme;
    private lastSpec;
    private maxElevs;
    private minElevs;
    private hoverT;
    private onHoverGeo;
    private lastSeaLevel;
    private lastStats;
    constructor(canvas: HTMLCanvasElement, engine: TerrainEngine, onHoverGeo?: (lat: number, lon: number, elevM: number) => void, theme?: ProfileTheme);
    render(spec: ProfileSliceSpec, seaLevelM?: number, samples?: number): void;
    redrawCached(): void;
}
//# sourceMappingURL=profile.d.ts.map