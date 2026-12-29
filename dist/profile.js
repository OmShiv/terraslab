function formatElev(meters) {
    const rounded = Math.round(meters);
    const sign = rounded > 0 ? "+" : rounded < 0 ? "−" : "";
    return `${sign}${Math.abs(rounded).toLocaleString("en-US")} m`;
}
/**
 * Standalone high-DPI HTML5 Canvas cross-section profile widget powered by
 * `TerrainEngine.extractBandEnvelope`, displaying tallest peaks, translucent ocean
 * fill, and deepest seabed/trench silhouettes across any geographic region.
 */
export class ElevationProfileCanvas {
    canvas;
    ctx;
    engine;
    theme;
    lastSpec = null;
    maxElevs = null;
    minElevs = null;
    hoverT = null;
    onHoverGeo;
    lastSeaLevel = 0;
    lastStats = { minM: -10381, maxM: 8849, minT: 0, maxT: 0 };
    constructor(canvas, engine, onHoverGeo, theme = {}) {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d");
        this.engine = engine;
        this.onHoverGeo = onHoverGeo ?? null;
        this.theme = {
            fontUi: theme.fontUi ?? '"Space Grotesk", system-ui, sans-serif',
            fontMono: theme.fontMono ?? '"JetBrains Mono", ui-monospace, monospace',
            seaLineColor: theme.seaLineColor ?? "#5eead4",
            peakStrokeColor: theme.peakStrokeColor ?? "rgba(245, 224, 178, 0.9)",
            trenchStrokeColor: theme.trenchStrokeColor ?? "rgba(56, 189, 248, 0.85)",
            peakDotColor: theme.peakDotColor ?? "#fbbf24",
            trenchDotColor: theme.trenchDotColor ?? "#38bdf8",
        };
        canvas.addEventListener("pointermove", (e) => {
            if (!this.lastSpec || !this.maxElevs || !this.minElevs)
                return;
            const rect = canvas.getBoundingClientRect();
            const padL = rect.width < 500 ? 34 : 50;
            const padR = rect.width < 500 ? 10 : 16;
            const t = (e.clientX - rect.left - padL) / Math.max(1, rect.width - padL - padR);
            if (t >= 0 && t <= 1) {
                this.hoverT = t;
                const u = this.lastSpec.u0 + (this.lastSpec.u1 - this.lastSpec.u0) * t;
                const midV = (this.lastSpec.v0 + this.lastSpec.v1) * 0.5;
                const idx = Math.min(this.maxElevs.length - 1, Math.round(t * (this.maxElevs.length - 1)));
                const elevM = this.maxElevs[idx] > 0 ? this.maxElevs[idx] : this.minElevs[idx];
                this.onHoverGeo?.(90 - 180 * midV, u * 360 - 180, elevM);
                this.redrawCached();
            }
        });
        canvas.addEventListener("pointerleave", () => {
            if (this.hoverT !== null) {
                this.hoverT = null;
                this.redrawCached();
            }
        });
    }
    render(spec, seaLevelM = 0, samples = 440) {
        this.lastSpec = spec;
        this.lastSeaLevel = seaLevelM;
        const res = this.engine.extractBandEnvelope(spec.u0, spec.u1, spec.v0, spec.v1, samples);
        this.maxElevs = res.maxElevs;
        this.minElevs = res.minElevs;
        this.lastStats = { minM: res.minM, maxM: res.maxM, minT: res.minT, maxT: res.maxT };
        this.redrawCached();
    }
    redrawCached() {
        if (!this.lastSpec || !this.maxElevs || !this.minElevs)
            return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const cssW = this.canvas.clientWidth || 640;
        const cssH = this.canvas.clientHeight || 110;
        if (this.canvas.width !== Math.round(cssW * dpr) || this.canvas.height !== Math.round(cssH * dpr)) {
            this.canvas.width = Math.round(cssW * dpr);
            this.canvas.height = Math.round(cssH * dpr);
        }
        const ctx = this.ctx;
        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, cssW, cssH);
        const compact = cssW < 500;
        const padL = compact ? 34 : 50;
        const padR = compact ? 10 : 16;
        const padT = compact ? 17 : 18;
        const padB = compact ? 8 : 14;
        const plotW = Math.max(10, cssW - padL - padR);
        const plotH = Math.max(10, cssH - padT - padB);
        const minAxis = -11200;
        const maxAxis = 9200;
        const elevToY = (m) => padT + ((maxAxis - m) / (maxAxis - minAxis)) * plotH;
        const seaY = elevToY(this.lastSeaLevel);
        ctx.font = `${compact ? 9 : 10}px ${this.theme.fontMono}`;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        const ticks = compact ? [8000, 0, -8000] : [8000, 4000, 0, -4000, -8000];
        for (const tick of ticks) {
            const y = elevToY(tick);
            ctx.strokeStyle = tick === 0 ? "rgba(94, 234, 212, 0.5)" : "rgba(148, 163, 184, 0.12)";
            ctx.lineWidth = tick === 0 ? 1 : 0.75;
            ctx.setLineDash(tick === 0 ? [4, 3] : []);
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(padL + plotW, y);
            ctx.stroke();
            ctx.fillStyle = tick === 0 ? this.theme.seaLineColor : "rgba(148, 163, 184, 0.65)";
            const lbl = tick === 0 ? "0m" : `${tick > 0 ? "+" : ""}${tick / 1000}${compact ? "k" : "km"}`;
            ctx.fillText(lbl, padL - 5, y);
        }
        ctx.setLineDash([]);
        const maxE = this.maxElevs;
        const minE = this.minElevs;
        const n = maxE.length;
        ctx.beginPath();
        ctx.moveTo(padL, seaY);
        for (let i = 0; i < n; i++) {
            const x = padL + (i / (n - 1)) * plotW;
            ctx.lineTo(x, Math.max(seaY, elevToY(minE[i])));
        }
        ctx.lineTo(padL + plotW, seaY);
        ctx.closePath();
        const waterGrad = ctx.createLinearGradient(0, seaY, 0, padT + plotH);
        waterGrad.addColorStop(0, "rgba(45, 212, 191, 0.30)");
        waterGrad.addColorStop(0.4, "rgba(14, 116, 180, 0.36)");
        waterGrad.addColorStop(1, "rgba(12, 42, 92, 0.56)");
        ctx.fillStyle = waterGrad;
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(padL, seaY);
        for (let i = 0; i < n; i++) {
            const x = padL + (i / (n - 1)) * plotW;
            ctx.lineTo(x, Math.min(seaY, elevToY(maxE[i])));
        }
        ctx.lineTo(padL + plotW, seaY);
        ctx.closePath();
        const peakGrad = ctx.createLinearGradient(0, padT, 0, seaY);
        peakGrad.addColorStop(0, "rgba(248, 250, 252, 0.85)");
        peakGrad.addColorStop(0.45, "rgba(229, 184, 105, 0.65)");
        peakGrad.addColorStop(1, "rgba(120, 110, 96, 0.45)");
        ctx.fillStyle = peakGrad;
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(padL, padT + plotH);
        for (let i = 0; i < n; i++) {
            const x = padL + (i / (n - 1)) * plotW;
            ctx.lineTo(x, elevToY(minE[i]));
        }
        ctx.lineTo(padL + plotW, padT + plotH);
        ctx.closePath();
        ctx.fillStyle = "rgba(15, 23, 36, 0.90)";
        ctx.fill();
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
            const x = padL + (i / (n - 1)) * plotW;
            const y = elevToY(maxE[i]);
            if (i === 0)
                ctx.moveTo(x, y);
            else
                ctx.lineTo(x, y);
        }
        ctx.strokeStyle = this.theme.peakStrokeColor;
        ctx.lineWidth = 1.3;
        ctx.stroke();
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
            const x = padL + (i / (n - 1)) * plotW;
            const y = elevToY(minE[i]);
            if (i === 0)
                ctx.moveTo(x, y);
            else
                ctx.lineTo(x, y);
        }
        ctx.strokeStyle = this.theme.trenchStrokeColor;
        ctx.lineWidth = 1.2;
        ctx.stroke();
        const maxX = padL + this.lastStats.maxT * plotW;
        const maxY = elevToY(this.lastStats.maxM);
        ctx.fillStyle = this.theme.peakDotColor;
        ctx.beginPath();
        ctx.arc(maxX, maxY, 3.2, 0, Math.PI * 2);
        ctx.fill();
        const minX = padL + this.lastStats.minT * plotW;
        const minY = elevToY(this.lastStats.minM);
        ctx.fillStyle = this.theme.trenchDotColor;
        ctx.beginPath();
        ctx.arc(minX, minY, 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.textBaseline = "top";
        const reliefM = Math.round(this.lastStats.maxM - this.lastStats.minM);
        const rightSummary = compact
            ? `${formatElev(this.lastStats.maxM)} / ${formatElev(this.lastStats.minM)} (${(reliefM / 1000).toFixed(1)}km)`
            : `Peak ${formatElev(this.lastStats.maxM)}  ·  Trench ${formatElev(this.lastStats.minM)}  ·  Total Relief ${reliefM.toLocaleString("en-US")} m`;
        ctx.textAlign = "right";
        ctx.font = `${compact ? 9.5 : 10}px ${this.theme.fontMono}`;
        const rightW = ctx.measureText(rightSummary).width;
        ctx.fillStyle = "rgba(203, 213, 225, 0.9)";
        ctx.fillText(rightSummary, padL + plotW, 2.5);
        const maxLeftW = Math.max(40, plotW - rightW - 16);
        ctx.textAlign = "left";
        ctx.fillStyle = "rgba(226, 232, 240, 0.88)";
        ctx.font = `600 ${compact ? 9.5 : 10.5}px ${this.theme.fontUi}`;
        let leftLabel = compact ? "Peak / Trench" : this.lastSpec.label;
        if (ctx.measureText(leftLabel).width > maxLeftW) {
            while (leftLabel.length > 1 && ctx.measureText(`${leftLabel}…`).width > maxLeftW) {
                leftLabel = leftLabel.slice(0, -1);
            }
            leftLabel = `${leftLabel.trimEnd()}…`;
        }
        ctx.fillText(leftLabel, padL, 2);
        if (this.hoverT !== null) {
            const hx = padL + this.hoverT * plotW;
            const idx = Math.min(n - 1, Math.round(this.hoverT * (n - 1)));
            const hiM = maxE[idx];
            const loM = minE[idx];
            ctx.strokeStyle = "rgba(248, 250, 252, 0.45)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(hx, padT);
            ctx.lineTo(hx, padT + plotH);
            ctx.stroke();
            const u = this.lastSpec.u0 + (this.lastSpec.u1 - this.lastSpec.u0) * this.hoverT;
            const lon = u * 360 - 180;
            const lonLbl = `${Math.abs(lon).toFixed(1)}°${lon >= 0 ? "E" : "W"}`;
            const tip = `${lonLbl}  Peak ${formatElev(hiM)} / Floor ${formatElev(loM)}`;
            ctx.textAlign = hx > cssW * 0.6 ? "right" : "left";
            ctx.fillStyle = "#f8fafc";
            ctx.fillText(tip, hx + (hx > cssW * 0.6 ? -8 : 8), padT + 2);
        }
        ctx.restore();
    }
}
//# sourceMappingURL=profile.js.map