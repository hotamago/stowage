/**
 * Colors of the two stylesheets. `surface` is what the text colors were chosen for: the menu paints it itself
 * (src/ui/surface.ts), because the theme or another extension may leave nothing behind the text.
 */
export const VARIANTS = {
    dark: {
        surface: '#2e2e32',
        text: '#ffffff', dim: 'rgba(255, 255, 255, 0.66)', faint: 'rgba(255, 255, 255, 0.28)',
        fill: 'rgba(255, 255, 255, 0.10)', hover: 'rgba(255, 255, 255, 0.07)', line: 'rgba(255, 255, 255, 0.09)',
        accentfade: '0.55', accentlift: '22%',
        code: '#dc8add', command: '#8ff0a4', address: '#7fd6de', email: '#ffbe6f', link: '#99c1f1', files: '#f9e07a',
    },
    light: {
        surface: '#fafafb',
        text: '#1d1d20', dim: 'rgba(0, 0, 0, 0.64)', faint: 'rgba(0, 0, 0, 0.26)',
        fill: 'rgba(0, 0, 0, 0.08)', hover: 'rgba(0, 0, 0, 0.05)', line: 'rgba(0, 0, 0, 0.10)',
        accentfade: '0.75', accentlift: '0%',
        code: '#813d9c', command: '#1a7f4b', address: '#0f7c8a', email: '#b84a00', link: '#1a5fb4', files: '#946800',
    },
};
