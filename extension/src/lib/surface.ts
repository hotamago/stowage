/** Our part of an actor's inline style. Other extensions keep theirs there too (Blur my Shell: the corners). Pure. */

const OURS = /background-color: rgba\([^)]*\) \/\* stowage \*\/; ?/g;

export function withSurface(style: string | null, [red, green, blue, alpha]: readonly [number, number, number, number]): string {
    const others = (style ?? '').replace(OURS, '').trim();
    return `background-color: rgba(${red}, ${green}, ${blue}, ${alpha.toFixed(2)}) /* stowage */; ${others}`.trim();
}
