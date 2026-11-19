/** P-10 proof: the verdicts come from the checkout's real admission code, not a local copy. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const checkout = 'C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5'
const modulePath = resolve(checkout, 'packages/boot/app-boot/src/plugin-compatibility.ts')
const moduleUrl = pathToFileURL(modulePath).href
const digest = createHash('sha256').update(readFileSync(modulePath)).digest('hex')
const load = await import(moduleUrl)
const manifest = JSON.parse(readFileSync('packages/controller/package.json', 'utf8'))

console.log('import-url =', moduleUrl)
console.log('module-sha256 =', digest)
console.log('getDshRuntimeVersion() =', load.getDshRuntimeVersion())
const tested = load.evaluatePluginCompatibility(manifest, {}, '0.2.2-rc.5')
const refused = load.evaluatePluginCompatibility(manifest, {}, '0.2.1-rc.5')
const untested = load.evaluatePluginCompatibility(manifest, {}, '0.2.3')
console.log('on 0.2.2-rc.5 =', tested === undefined ? 'accepted' : 'refused')
console.log('on 0.2.1-rc.5 =', refused === undefined ? 'accepted' : JSON.stringify(refused.requirements))
console.log('on 0.2.3     =', untested === undefined ? 'accepted (policy, not evidence)' : 'refused')
if (tested !== undefined || refused === undefined || untested !== undefined) process.exit(1)
console.log('PROOF PASS: real admission module import verified')
