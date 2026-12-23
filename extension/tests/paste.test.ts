import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pasteCombo} from '../src/lib/paste.ts';

test('terminal by category pastes with Ctrl+Shift+V', () => {
    assert.equal(pasteCombo('text', 'GNOME;Network;TerminalEmulator;', 'org.gnome.Nautilus'), 'ctrl-shift-v');
});

test('terminal by id without categories pastes with Ctrl+Shift+V', () => {
    assert.equal(pasteCombo('text', null, 'org.gnome.Ptyxis.Devel'), 'ctrl-shift-v');
    assert.equal(pasteCombo('image', null, 'Alacritty'), 'ctrl-shift-v');
});

test('ordinary app pastes text with Shift+Insert', () => {
    assert.equal(pasteCombo('text', 'Utility;TextEditor;', 'org.gnome.TextEditor'), 'shift-insert');
    assert.equal(pasteCombo('link', null, 'firefox'), 'shift-insert');
});

test('ordinary app pastes images and files with Ctrl+V', () => {
    assert.equal(pasteCombo('image', null, 'org.gnome.Showtime'), 'ctrl-v');
    assert.equal(pasteCombo('files', 'Utility;', 'org.gnome.Nautilus'), 'ctrl-v');
});

test('no app pastes text with Shift+Insert', () => {
    assert.equal(pasteCombo('text', null, ''), 'shift-insert');
});
