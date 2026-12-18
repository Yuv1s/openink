import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Runs pdfsig and qpdf from PATH (CI installs them), or else in the openink-pdftools image
// (tools/pdftools.Dockerfile). Never skips: with neither, every check fails and says why.

export const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
export const outDir = path.join(repoRoot, 'test', 'out')

type Tool = 'pdfsig' | 'qpdf'
export interface ToolResult {
  status: number | null
  stdout: string
  stderr: string
}

/**
 * The real path of a program, from absolute PATH entries, that is not inside the repository once links are followed.
 * A bare name is never spawned: on Windows that searches the working directory (the repository) first.
 */
export function resolveTool(name: string, searchPath = process.env.PATH ?? ''): string | undefined {
  const root = realpathSync(repoRoot)
  for (const dir of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    const file = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name)
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue
    const real = realpathSync(file)
    const relative = path.relative(root, real)
    if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return real
  }
}

const pdfsig = resolveTool('pdfsig')
const qpdf = resolveTool('qpdf')
const local = pdfsig !== undefined && qpdf !== undefined

// The repository is mounted at /w, so only files inside it can be named.
function inContainer(arg: string): string {
  if (!path.isAbsolute(arg)) return arg
  const relative = path.relative(repoRoot, arg)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`${arg} is outside the repository`)
  return `/w/${relative.split(path.sep).join('/')}`
}

export function runPdfTool(tool: Tool, args: string[]): ToolResult {
  const mount = `${repoRoot.replaceAll('\\', '/').replace(/\/$/, '')}:/w`
  const docker = local ? undefined : resolveTool('docker')
  const [command, argv] = local
    ? [tool === 'pdfsig' ? pdfsig : qpdf, args]
    : [docker, ['run', '--rm', '--pull=never', '--network=none', '-v', mount, 'openink-pdftools', tool, ...args.map(inContainer)]]
  const result = command === undefined ? undefined : spawnSync(command, argv, { encoding: 'utf8', timeout: 120_000 })
  if (result === undefined || result.error || (!local && result.status === 125)) {
    throw new Error(
      `Could not run ${tool}: put pdfsig and qpdf on PATH, or build the image with ` +
        `"docker build -t openink-pdftools -f tools/pdftools.Dockerfile tools". ` +
        (result === undefined ? 'docker is not on PATH (outside the repository).' : (result.error?.message ?? result.stderr)),
    )
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const lines = (text: string) => text.split(/\r?\n/).map((line) => line.trim())

/** Every "- " line pdfsig prints, for all signatures, without the "- ". */
export function pdfsigLines(file: string): string[] {
  const { stdout, stderr } = runPdfTool('pdfsig', [file])
  return [...lines(stdout), ...lines(stderr)].filter((line) => line.startsWith('- ')).map((line) => line.slice(2))
}

/** Throws unless pdfsig finds exactly one signature, valid, CAdES and over the whole file, and qpdf --check is clean. */
export function checkSignedPdf(file: string): { pdfsig: string; qpdf: string } {
  const sig = runPdfTool('pdfsig', [file])
  const qpdf = runPdfTool('qpdf', ['--check', file])
  const found = lines(sig.stdout)
  const problems = [
    'Signature Validation: Signature is Valid.',
    'Signature Type: ETSI.CAdES.detached',
    'Total document signed',
  ]
    .filter((line) => !found.includes(`- ${line}`))
    .map((line) => `pdfsig did not report "${line}"`)
  if (sig.status !== 0) problems.push(`pdfsig exited ${sig.status}`)
  if (found.filter((line) => /^Signature #\d+:$/.test(line)).length !== 1) problems.push('pdfsig did not find exactly one signature')
  // Without a ~/.pki/nssdb, poppler says so and carries on with an empty NSS; anything else on stderr is a parse problem.
  const noDatabase = 'NSS_Init failed: security library: bad database.'
  if (lines(sig.stderr).some((line) => line !== '' && line !== noDatabase)) problems.push('pdfsig wrote to stderr')
  if (qpdf.status !== 0 || qpdf.stderr.trim() !== '') problems.push(`qpdf --check exited ${qpdf.status}`)
  if (problems.length > 0) {
    throw new Error(
      `${file}: ${problems.join('; ')}\n--- pdfsig ---\n${sig.stdout}${sig.stderr}\n--- qpdf --check ---\n${qpdf.stdout}${qpdf.stderr}`,
    )
  }
  return { pdfsig: sig.stdout, qpdf: qpdf.stdout }
}
