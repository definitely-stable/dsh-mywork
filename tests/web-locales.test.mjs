/**
 * P-14: the panel's locale fallback policy is explicit, not accidental.
 *
 * The platform locale service owns the active language; this module only
 * supplies the words. The platform ships eight built-in locales
 * (`de,en,es,fr,ja,pt,ru,zh`, W1 05), while MyWork writes two dictionaries:
 * `ru` is native, `en` is the deliberate fallback for every other locale
 * (`zh` included). The policy this suite pins:
 *
 *   - the registration payload carries exactly the eight platform locales,
 *     each once (no double registration of `ru` and no accidental gaps);
 *   - every non-native locale shares the English dictionary by reference, so a
 *     `de`/`fr`/`ja`/… reader gets English on purpose, not because a lookup
 *     happened to miss;
 *   - an unsupported or regional id normalizes to a supported language
 *     (`ru-RU` → `ru`, `de-DE` → `en`) and an unsupported language → `en`;
 *   - `staticTranslate` — the path used when the page has no locale service,
 *     and when the platform's bound translate returns a raw key — resolves every
 *     dictionary key for every locale, never throws on `document.lang` de/fr,
 *     and still renders an out-of-dictionary key as itself (visibly wrong, never
 *     blank: the module contract).
 *
 * `locales.ts` is imported from its TypeScript source (Node strips the types),
 * the same way the other web suites load the pure client modules.
 */

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { webDir } from './lib/web-bundle.mjs'

const locales = await import(pathToFileURL(join(webDir, 'src', 'client', 'locales.ts')).href)

/** The eight built-in platform locales as W1 05 records them (0.2.2). */
const PLATFORM_LOCALES = ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh']

test('P-14: the policy declares the eight platform locales and an English fallback', () => {
  assert.deepEqual([...locales.PLATFORM_LOCALES], PLATFORM_LOCALES)
  assert.equal(locales.FALLBACK_LANGUAGE, 'en')
  assert.deepEqual([...locales.NATIVE_LOCALES], ['en', 'ru'])
})

test('P-14: every platform locale is registered exactly once; ru keeps its native dictionary', () => {
  const registered = Object.keys(locales.DICTIONARIES)
  assert.deepEqual([...registered].sort(), [...PLATFORM_LOCALES].sort(),
    'the registration payload is the eight platform locales')
  assert.equal(new Set(registered).size, PLATFORM_LOCALES.length, 'no locale is registered twice')
  assert.equal(registered.filter(language => language === 'ru').length, 1, 'ru is registered once, natively')
  assert.equal(locales.DICTIONARIES.ru['lane.active'], 'В работе')
  assert.equal(locales.DICTIONARIES.en['lane.active'], 'In progress')
})

test('P-14: the non-native locales deliberately share the English dictionary', () => {
  for (const language of ['de', 'es', 'fr', 'ja', 'pt', 'zh']) {
    assert.equal(locales.DICTIONARIES[language], locales.DICTIONARIES.en,
      `${language} is an explicit English fallback, not an accidental miss`)
  }
  // The fallback is not a blanket alias: ru is a dictionary of its own.
  assert.notEqual(locales.DICTIONARIES.ru, locales.DICTIONARIES.en)
})

test('P-14: dictionaryFor resolves regional and unsupported ids deliberately', () => {
  for (const language of ['ru', 'ru-RU', 'RU', 'ru_RU']) {
    assert.equal(locales.dictionaryFor(language), locales.DICTIONARIES.ru, `native ru for ${JSON.stringify(language)}`)
  }
  for (const language of [...PLATFORM_LOCALES.filter(language => language !== 'ru'), 'en-US', 'de-DE', 'fr-FR', 'zh-CN', 'nl', 'xx', '']) {
    assert.equal(locales.dictionaryFor(language), locales.DICTIONARIES.en, `English fallback for ${JSON.stringify(language)}`)
  }
})

test('P-14: staticTranslate resolves every key for every locale and never breaks on de/fr document.lang', () => {
  for (const language of [...PLATFORM_LOCALES, 'nl', '']) {
    const translate = locales.staticTranslate(language)
    for (const key of Object.keys(locales.DICTIONARIES.en)) {
      const text = translate(key)
      assert.equal(typeof text, 'string', `${language}: ${key} must render a string`)
      assert.notEqual(text, key, `${language}: ${key} resolved through the fallback, not rendered as its key`)
    }
  }
  // document.lang `de`/`fr` (the no-locale-service path passes it here): English
  // words, not an exception and not raw keys.
  assert.equal(locales.staticTranslate('de-DE')('lane.active'), 'In progress')
  assert.equal(locales.staticTranslate('fr')('board.title'), 'My Work')
  assert.equal(locales.staticTranslate('ru-RU')('lane.active'), 'В работе')
  // The module contract survives: a key outside the closed set is visibly wrong,
  // never silently blank.
  assert.equal(locales.staticTranslate('de')('not.a.key'), 'not.a.key')
})

test('T12: selection, bulk-move, and search keys resolve cleanly in en and ru', () => {
  const keys = [
    'selection.count',
    'selection.scope',
    'selection.scopeAll',
    'selection.limit',
    'selection.truncated',
    'selection.selectAll',
    'selection.clear',
    'selection.toggle',
    'selection.announced',
    'bulk.move',
    'bulk.title',
    'bulk.none',
    'bulk.sending',
    'bulk.retry',
    'bulk.dismiss',
    'bulk.summary',
    'bulk.outcome.succeeded',
    'bulk.outcome.replayed',
    'bulk.outcome.refused',
    'bulk.outcome.unknown',
    'search.label',
    'search.placeholder',
    'search.clear',
    'search.empty',
  ]
  const en = locales.staticTranslate('en')
  const ru = locales.staticTranslate('ru')
  for (const key of keys) {
    assert.ok(key in locales.DICTIONARIES.en, `${key} exists in en`)
    assert.ok(key in locales.DICTIONARIES.ru, `${key} exists in ru`)
    assert.notEqual(en(key), key)
    assert.notEqual(ru(key), key)
  }
  assert.equal(en('selection.count', { n: 3 }), '3 selected')
  assert.equal(ru('selection.count', { n: 3 }), 'Выбрано: 3')
  assert.equal(en('bulk.outcome.replayed'), 'Already applied')
  assert.equal(ru('bulk.outcome.replayed'), 'Уже применено')
})
