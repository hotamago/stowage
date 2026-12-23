import assert from 'node:assert/strict';
import {test} from 'node:test';

import {SETTINGS, SETTING_KEYS, sanitize, serviceConfig, type KeySpec} from '../src/lib/settingsSpec.ts';

test('defaults are valid values', () => {
    for (const key of SETTING_KEYS) {
        const spec: KeySpec = SETTINGS[key];
        assert.match(key, /^[a-z]+(-[a-z]+)*$/);
        assert.deepEqual(sanitize(key, spec.default), spec.default, key);
    }
});

test('invalid values become valid ones', () => {
    assert.equal(sanitize('max-entries', 1), 10);
    assert.equal(sanitize('max-entries', Number.NaN), 500);
    assert.equal(sanitize('open-position', 'moon'), 'pointer');
    assert.equal(sanitize('private-mode', 'yes'), false);
    assert.deepEqual(sanitize('excluded-apps', ['a', 3, '']), ['a']);
});

test('the service gets its settings in its own units', () => {
    assert.deepEqual(serviceConfig(key => sanitize(key, SETTINGS[key].default)), {
        'move-to-top': ['b', true],
        'pinned-first': ['b', true],
        'max-entries': ['u', 500],
        'max-total-bytes': ['t', 256 * 1024 * 1024],
        'max-item-bytes': ['t', 64 * 1024 * 1024],
        'expire-days': ['u', 0],
        'images': ['b', true],
        'rich-text': ['b', true],
        'excluded-apps': ['as', []],
    });
});
