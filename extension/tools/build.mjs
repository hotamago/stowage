#!/usr/bin/env node
// Build the installable extension into dist/:
//   1. tsc compiles src/**/*.ts -> dist/**/*.js (1:1, ES modules for GJS)
//   2. static files, both stylesheet variants, schemas and translations
//   3. checks on the output (no broken relative imports, required files present)
import {execFileSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(root, '..');
const dist = join(root, 'dist');
const data = join(root, 'data');
const run = (command, args) => execFileSync(command, args, {stdio: 'inherit'});

rmSync(dist, {recursive: true, force: true});
run(join(root, 'node_modules', '.bin', 'tsc'), ['-p', join(root, 'tsconfig.json')]);

for (const entry of ['metadata.json', 'schemas', 'icons'])
    cpSync(join(data, entry), join(dist, entry), {recursive: true});
cpSync(join(repo, 'LICENSE'), join(dist, 'LICENSE'));
run('glib-compile-schemas', ['--strict', join(dist, 'schemas')]);

const VARIANTS = {
    dark: {
        text: '#ffffff', dim: 'rgba(255, 255, 255, 0.62)', faint: 'rgba(255, 255, 255, 0.28)',
        fill: 'rgba(255, 255, 255, 0.10)', hover: 'rgba(255, 255, 255, 0.07)', line: 'rgba(255, 255, 255, 0.09)',
        accentfade: '0.55', accentlift: '22%',
        code: '#dc8add', command: '#8ff0a4', address: '#7fd6de', email: '#ffbe6f', link: '#99c1f1', files: '#f9e07a',
    },
    light: {
        text: '#1d1d20', dim: 'rgba(0, 0, 0, 0.60)', faint: 'rgba(0, 0, 0, 0.26)',
        fill: 'rgba(0, 0, 0, 0.08)', hover: 'rgba(0, 0, 0, 0.05)', line: 'rgba(0, 0, 0, 0.10)',
        accentfade: '0.75', accentlift: '0%',
        code: '#813d9c', command: '#1a7f4b', address: '#0f7c8a', email: '#b84a00', link: '#1a5fb4', files: '#946800',
    },
};
const template = readFileSync(join(data, 'stylesheet.css.in'), 'utf8');
for (const [name, values] of Object.entries(VARIANTS)) {
    const css = template.replace(/^\/\*.*\*\/\n\n/, '').replace(/@(\w+)@/g, (_all, key) => {
        if (!(key in values))
            throw new Error(`stylesheet: unknown value ${key}`);
        return values[key];
    });
    writeFileSync(join(dist, `stylesheet-${name}.css`), css);
}

const po = join(repo, 'po');
for (const file of existsSync(po) ? readdirSync(po).filter(f => f.endsWith('.po')) : []) {
    const target = join(dist, 'locale', file.slice(0, -3), 'LC_MESSAGES');
    mkdirSync(target, {recursive: true});
    run('msgfmt', ['--check', '-o', join(target, 'stowage.mo'), join(po, file)]);
}

const walk = dir => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
});
const problems = [];
for (const file of walk(dist).filter(f => f.endsWith('.js'))) {
    for (const [, target] of readFileSync(file, 'utf8').matchAll(/from\s+'(\.[^']+)'/g)) {
        if (!target.endsWith('.js') || !existsSync(join(dirname(file), target)))
            problems.push(`${relative(root, file)}: bad import ${target}`);
    }
}
for (const required of ['extension.js', 'prefs.js', 'metadata.json', 'schemas/gschemas.compiled']) {
    if (!existsSync(join(dist, required)))
        problems.push(`missing dist/${required}`);
}
if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
}
console.log(`built ${relative(process.cwd(), dist) || dist}`);
