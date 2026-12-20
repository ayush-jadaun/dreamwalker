// Builds the relay into one file and ships it to the Azure VM with `az vm run-command` (no SSH, no open port 22):
//   node relay/deploy-azure.mjs
// VM and resource group come from DW_AZURE_VM / DW_AZURE_RG (defaults below). Creating the VM once: see
// "Your own relay on Azure" in README.md (relay/azure-vm-setup.sh is its cloud-init).
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
execFileSync(process.execPath, [join(here, 'deploy.mjs'), '--build'], { stdio: 'inherit' }) // the same bundle as the GCP deploy

const rg = process.env.DW_AZURE_RG || 'dw-relay-rg'
const vm = process.env.DW_AZURE_VM || 'dw-relay'
const code = readFileSync(join(here, 'dist', 'relay.mjs')).toString('base64')
// The script goes in a file: the code is too long for a Windows command line.
const script = join(mkdtempSync(join(tmpdir(), 'dw-relay-')), 'deploy.sh')
writeFileSync(
  script,
  `set -e\nmkdir -p /opt/dw\necho '${code}' | base64 -d > /opt/dw/relay.mjs.new\nmv /opt/dw/relay.mjs.new /opt/dw/relay.mjs\n` +
    'systemctl reset-failed dw-relay || true\nsystemctl restart dw-relay\nsleep 2\nsystemctl is-active dw-relay\n'
)
const az = process.platform === 'win32' ? 'az.cmd' : 'az'
const out = execFileSync(az, ['vm', 'run-command', 'invoke', '-g', rg, '-n', vm, '--command-id', 'RunShellScript', '--scripts', `@${script}`, '--query', 'value[0].message', '-o', 'tsv'], {
  shell: process.platform === 'win32',
  encoding: 'utf8'
})
console.log(out.trim())
console.log(/\bactive\b/.test(out) ? 'deployed: the relay is running the new code' : 'the relay did not come back up: check the output above')
