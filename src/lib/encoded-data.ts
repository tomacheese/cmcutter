import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomicSync } from '@book000/node-utils'

export function readEncodedData(encodedDataPath: string): string[] {
  if (!fs.existsSync(encodedDataPath)) {
    return []
  }

  const contents = fs.readFileSync(encodedDataPath, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(contents)
  } catch (error) {
    throw new Error(
      `Encoded data file is not valid JSON: ${encodedDataPath} (${error instanceof Error ? error.message : String(error)})`
    )
  }

  if (
    !Array.isArray(parsed) ||
    parsed.some((entry) => typeof entry !== 'string')
  ) {
    throw new TypeError(
      `Encoded data file is not an array of strings: ${encodedDataPath}`
    )
  }

  return parsed as string[]
}

function resolveWritePath(encodedDataPath: string): string {
  let absolutePath = path.resolve(encodedDataPath)
  const visited = new Set<string>()

  while (true) {
    if (visited.has(absolutePath)) {
      throw new Error(
        `Encoded data file contains a symbolic link cycle: ${absolutePath}`
      )
    }
    visited.add(absolutePath)

    let stat: fs.Stats
    try {
      stat = fs.lstatSync(absolutePath)
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return absolutePath
      }
      throw error
    }

    if (!stat.isSymbolicLink()) {
      return absolutePath
    }

    absolutePath = path.resolve(
      fs.realpathSync(path.dirname(absolutePath)),
      fs.readlinkSync(absolutePath)
    )
  }
}

export function assertEncodedDataDirectoryWritable(
  encodedDataPath: string
): void {
  const directoryPath = path.dirname(resolveWritePath(encodedDataPath))
  try {
    fs.accessSync(directoryPath, fs.constants.W_OK | fs.constants.X_OK)
  } catch (error) {
    throw new Error(
      `Encoded data directory is not writable: ${directoryPath} (${error instanceof Error ? error.message : String(error)})`
    )
  }
}

export function writeEncodedData(
  encodedDataPath: string,
  entries: string[]
): void {
  writeJsonAtomicSync(encodedDataPath, entries, { indent: 2, mode: 0o600 })
}
