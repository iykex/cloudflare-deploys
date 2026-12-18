// The few Node APIs the worker uses, so `tsc` type-checks without @types/node.
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: string[],
    options: { cwd?: string; timeout?: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}
declare module 'node:fs' {
  export function readFileSync(path: string, encoding: 'utf8'): string
}
declare module 'node:os' {
  export function homedir(): string
}
declare const process: { env: Record<string, string | undefined> }
