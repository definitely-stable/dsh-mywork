/** Direct admission-level proof: a manifest with the old exact pin is refused by the checkout code. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const checkout = resolve('C:/Reposit/deepseek-harness/dsh-0.2.2-rc.5')
const { evaluatePluginCompatibility } = await import(
  pathToFileURL(resolve(checkout, 'packages/boot/app-boot/src/plugin-compatibility.ts')).href)
for (const pkg of ['controller', 'web']) {
  const manifest = JSON.parse(readFileSync(`packages/${pkg}/package.json`, 'utf8'))
  const oldPin = { ...manifest, engines: { ...manifest.engines, dsh: '0.2.1-rc.5' } }
  const onTested = evaluatePluginCompatibility(oldPin, {}, '0.2.2-rc.5')
  const onOld = evaluatePluginCompatibility(oldPin, {}, '0.2.1-rc.5')
  console.log(`${pkg}: old pin vs runtime 0.2.2-rc.5 ->`, onTested === undefined ? 'ACCEPTED (defect)' : `REFUSED ${JSON.stringify(onTested.requirements)}`)
  console.log(`${pkg}: old pin vs runtime 0.2.1-rc.5 ->`, onOld === undefined ? 'accepted (it was the matching runtime)' : `REFUSED ${JSON.stringify(onOld.requirements)}`)
  if (onTested === undefined || onOld !== undefined) process.exit(1)
}
console.log('PROOF PASS: exact old pin is refused on the target, accepted on its own historical runtime')
