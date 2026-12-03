import { format } from 'date-fns'
import { saveAs } from 'file-saver'
import { v4 as uuid } from 'uuid'

import { dataflashLogStorage, tempDataflashLogStorage } from '@/libs/videoStorage'

/**
 * A dataflash log being saved as it is captured.
 */
export interface DataflashLogRecording {
  /**
   * Name the log will be saved under
   */
  fileName: string
  /**
   * Backs up the next consecutive bytes of the log
   */
  append: (bytes: Uint8Array) => void
  /**
   * Merges the backed-up bytes into the saved log, rejecting if that failed. The backup is kept until it succeeds.
   */
  finish: () => Promise<void>
}

const captureLockName = 'cockpit-dataflash-log-capture'
const mimeType = 'application/octet-stream'

const backupChunkKey = (fileName: string, index: number): string => `${fileName}_${index}`
const backupFileName = (key: string): string => key.slice(0, key.lastIndexOf('_'))
const backupChunkIndex = (key: string): number => Number(key.slice(key.lastIndexOf('_') + 1))

/**
 * Hold the capture lock, so a single Cockpit window on this computer captures, and recovery never takes the backup of a
 * log another window is still writing.
 * @returns {Promise<(() => void) | undefined>} Releases the lock, or undefined when another window holds it
 */
export const acquireDataflashCaptureLock = (): Promise<(() => void) | undefined> => {
  // ponytail: without the Web Locks API (pages served over plain HTTP) windows can not coordinate, so two windows
  // would both capture and could recover each other's backup. Fall back to a BroadcastChannel claim if that matters.
  if (!navigator.locks) return Promise.resolve(() => undefined)
  return new Promise((resolve) => {
    navigator.locks
      .request(captureLockName, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(undefined)
          return
        }
        return new Promise<void>((release) => resolve(release))
      })
      .catch((error) => {
        console.warn('Could not lock the dataflash log capture.', error)
        resolve(() => undefined)
      })
  })
}

/**
 * Starts saving a dataflash log. Its bytes are backed up as they arrive and merged into one file when it finishes.
 * @param {Date} dateStart - When the log started, which names the file
 * @returns {DataflashLogRecording} Handle to append to and finish the log
 */
export const startDataflashLogRecording = (dateStart: Date): DataflashLogRecording => {
  const fileName = `dataflash_${format(dateStart, 'yyyy-MM-dd_HH-mm-ss')}_${uuid().slice(0, 8)}.bin`
  // A chunk whose backup failed is kept in memory instead, so the failure costs crash protection and not log bytes
  const unsaved = new Map<number, Blob>()
  let chunkCount = 0
  let writes = Promise.resolve()

  const append = (bytes: Uint8Array): void => {
    const index = chunkCount++
    const blob = new Blob([bytes], { type: mimeType })
    writes = writes.then(() =>
      tempDataflashLogStorage.setItem(backupChunkKey(fileName, index), blob).catch((error) => {
        console.warn(`Could not back up part ${index} of the dataflash log "${fileName}".`, error)
        unsaved.set(index, blob)
      })
    )
  }

  const finish = async (): Promise<void> => {
    await writes
    if (chunkCount === 0) return
    const keys = Array.from({ length: chunkCount }, (_, index) => backupChunkKey(fileName, index))
    const parts = await Promise.all(
      keys.map(async (key, index) => unsaved.get(index) ?? (await tempDataflashLogStorage.getItem(key)))
    )
    const missingPart = parts.findIndex((part) => !part)
    if (missingPart !== -1) throw new Error(`Part ${missingPart} of the dataflash log "${fileName}" could not be read.`)
    await dataflashLogStorage.setItem(fileName, new Blob(parts as Blob[], { type: mimeType }))
    await Promise.all(keys.map((key) => tempDataflashLogStorage.removeItem(key))).catch((error) =>
      console.warn(`Could not remove the backup of the dataflash log "${fileName}".`, error)
    )
  }

  return { fileName, append, finish }
}

/**
 * Saves the dataflash logs whose capture was interrupted, by a crash or by Cockpit closing, from their backups.
 * Only call it while holding the capture lock.
 * @returns {Promise<number>} How many logs were recovered
 */
export const recoverInterruptedDataflashLogs = async (): Promise<number> => {
  const backups = new Map<string, string[]>()
  for (const key of await tempDataflashLogStorage.keys()) {
    const fileName = backupFileName(key)
    backups.set(fileName, [...(backups.get(fileName) ?? []), key])
  }
  let recovered = 0
  for (const [fileName, keys] of backups) {
    try {
      keys.sort((a, b) => backupChunkIndex(a) - backupChunkIndex(b))
      const parts = (await Promise.all(keys.map((key) => tempDataflashLogStorage.getItem(key)))).filter(
        (part): part is Blob => !!part
      )
      const merged = new Blob(parts, { type: mimeType })
      // A log saved in full is at least as large as its backup, which misses the parts that failed to back up
      const saved = await dataflashLogStorage.getItem(fileName)
      if (merged.size > (saved?.size ?? 0)) {
        await dataflashLogStorage.setItem(fileName, merged)
        recovered++
      }
      await Promise.all(keys.map((key) => tempDataflashLogStorage.removeItem(key)))
    } catch (error) {
      console.warn(`Could not recover the interrupted dataflash log "${fileName}".`, error)
    }
  }
  return recovered
}

/**
 * Lists the saved dataflash logs.
 * @returns {Promise<string[]>} File names, the most recent first
 */
export const listDataflashLogs = async (): Promise<string[]> => {
  return (await dataflashLogStorage.keys()).sort().reverse()
}

/**
 * Deletes a saved dataflash log.
 * @param {string} fileName - Name of the log
 * @returns {Promise<void>}
 */
export const deleteDataflashLog = async (fileName: string): Promise<void> => {
  await dataflashLogStorage.removeItem(fileName)
}

/**
 * Downloads a saved dataflash log to the user's machine.
 * @param {string} fileName - Name of the log
 * @returns {Promise<boolean>} Whether the log was found
 */
export const downloadDataflashLog = async (fileName: string): Promise<boolean> => {
  const blob = await dataflashLogStorage.getItem(fileName)
  if (!blob) return false
  saveAs(blob, fileName)
  return true
}
