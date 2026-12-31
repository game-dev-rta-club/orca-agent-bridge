import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lstat, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'

const run = promisify(execFile)

// The Apple Silicon Homebrew prefix can itself be a Git checkout. Only
// recognize installed formula binaries at that exact boundary. A nested
// checkout anywhere in the Cellar still disqualifies the candidate.
const brewNode = /^\/opt\/homebrew\/Cellar\/node(?:@\d+)?\/\d+\.\d+\.\d+(?:_\d+)?\/bin\/node$/
const brewVolta = /^\/opt\/homebrew\/Cellar\/volta\/\d+\.\d+\.\d+(?:_\d+)?\/bin\/volta-shim$/

export async function checkNodeLocation(file, { probe = false, stat = lstat } = {}) {
  for (let folder = dirname(file); folder !== dirname(folder); folder = dirname(folder)) {
    let dot
    try {
      dot = await stat(join(folder, '.git'))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      continue
    }
    if (folder !== '/opt/homebrew' || !dot.isDirectory() ||
        !(brewNode.test(file) || (probe && brewVolta.test(file)))) throw Error('checkout executable')
    const keg = dirname(dirname(file))
    for (const path of [file, join(keg, 'INSTALL_RECEIPT.json')]) {
      const entry = await stat(path)
      if (!entry.isFile() || entry.uid !== process.getuid() || (entry.mode & 0o022)) {
        throw Error('untrusted Homebrew installation')
      }
    }
  }
}

export async function nodeExecutable() {
  const env = { ...process.env }
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  delete env._VOLTA_TOOL_RECURSION
  for (const folder of (process.env.PATH || '').split(':')) {
    if (!isAbsolute(folder)) continue
    try {
      const binary = join(folder, 'node')
      const executable = await realpath(binary)
      await checkNodeLocation(executable, { probe: true })
      // Use the resolved runtime, not a version-manager shim that might switch
      // versions or execute code based on the project's package.json.
      // Shims such as Volta select the tool by the invoked name ("node").
      const { stdout } = await run(binary, ['--print', 'JSON.stringify([process.versions.node,process.execPath])'],
        { cwd: homedir(), timeout: 5000, env })
      const [version, path] = JSON.parse(stdout)
      if (!/^\d+\.\d+\.\d+(?:-.*)?$/.test(version) || !isAbsolute(path)) continue
      const [major, minor] = version.split('.').map(Number)
      if (major < 22 || (major === 22 && minor < 14)) continue
      const fixed = await realpath(path)
      await checkNodeLocation(fixed)
      return fixed
    } catch { /* try the next absolute entry */ }
  }
  throw Object.assign(Error('Node 22.14 required'), { code: 'NODE_UNAVAILABLE' })
}
