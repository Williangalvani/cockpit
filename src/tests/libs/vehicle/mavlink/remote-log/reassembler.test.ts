import { expect, test } from 'vitest'

import { RemoteLogReassembler } from '@/libs/vehicle/mavlink/remote-log/reassembler'

const block = (seqno: number): Uint8Array => new Uint8Array(200).fill((seqno % 250) + 1)
const blockAt = (bytes: Uint8Array, index: number): number[] =>
  Array.from(bytes.subarray(index * 200, index * 200 + 200))
const joined = (chunks: Uint8Array[]): Uint8Array => {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  chunks.reduce((offset, chunk) => (bytes.set(chunk, offset), offset + chunk.length), 0)
  return bytes
}

test('reassembles blocks received in order', () => {
  const reassembler = new RemoteLogReassembler()
  for (let seqno = 0; seqno < 5; seqno++) {
    expect(reassembler.receive(seqno, block(seqno), 0)).toEqual({ status: 'stored', newlyMissing: [] })
  }
  const log = joined(reassembler.finish())
  expect(log.length).toBe(1000)
  expect(blockAt(log, 4)).toEqual(Array.from(block(4)))
  expect(reassembler.stats).toEqual({ blocks: 5, bytes: 1000, duplicates: 0, missing: 0, givenUp: 0 })
})

test('puts blocks received out of order back in place, NACKing the gap once found', () => {
  const reassembler = new RemoteLogReassembler()
  reassembler.receive(0, block(0), 0)
  expect(reassembler.receive(3, block(3), 0).newlyMissing).toEqual([1, 2])
  expect(reassembler.stats.missing).toBe(2)
  expect(reassembler.receive(2, block(2), 0).newlyMissing).toEqual([])
  reassembler.receive(1, block(1), 0)
  expect(reassembler.stats.missing).toBe(0)
  const log = joined(reassembler.finish())
  expect([0, 1, 2, 3].map((index) => blockAt(log, index)[0])).toEqual([1, 2, 3, 4])
})

test('counts duplicates without storing them twice', () => {
  const reassembler = new RemoteLogReassembler()
  reassembler.receive(0, block(0), 0)
  expect(reassembler.receive(0, block(0), 10).status).toBe('duplicate')
  expect(reassembler.stats).toMatchObject({ blocks: 1, duplicates: 1 })
})

test('re-NACKs a missing block at most every nackIntervalMs, and stops once giving up on it', () => {
  const reassembler = new RemoteLogReassembler({ nackIntervalMs: 100, giveUpAfterMs: 1000 })
  reassembler.receive(0, block(0), 0)
  reassembler.receive(3, block(3), 0)
  expect(reassembler.takeNacks(50)).toEqual([])
  expect(reassembler.takeNacks(100)).toEqual([1, 2])
  expect(reassembler.takeNacks(150)).toEqual([])
  expect(reassembler.takeNacks(200, 1)).toEqual([1])
  expect(reassembler.takeNacks(200)).toEqual([2])
  expect(reassembler.takeNacks(1000)).toEqual([])
  expect(reassembler.stats.missing).toBe(2)
})

test('zero-fills the holes it gave up on', () => {
  const reassembler = new RemoteLogReassembler()
  reassembler.receive(0, block(0), 0)
  reassembler.receive(2, block(2), 0)
  const log = joined(reassembler.finish())
  expect(log.length).toBe(600)
  expect(blockAt(log, 1).every((byte) => byte === 0)).toBe(true)
  expect(blockAt(log, 2)).toEqual(Array.from(block(2)))
  expect(reassembler.stats).toMatchObject({ missing: 0, givenUp: 1 })
})

test('hands out a chunk once complete, and an incomplete one once its holes can no longer arrive', () => {
  const reassembler = new RemoteLogReassembler({ chunkBlocks: 4 })
  const chunks: Uint8Array[] = []
  const drain = (): void => {
    for (let chunk = reassembler.takeCompletedChunk(); chunk; chunk = reassembler.takeCompletedChunk())
      chunks.push(chunk)
  }
  ;[0, 1, 2, 3].forEach((seqno) => reassembler.receive(seqno, block(seqno), 0))
  drain()
  expect(chunks.map((chunk) => chunk.length)).toEqual([800])

  // Block 6 never arrives: chunk 1 (blocks 4 to 7), and every chunk after it, waits until the newest block is further
  // ahead of block 7 than the vehicle can still be resending
  for (let seqno = 4; seqno <= 263; seqno++) {
    if (seqno !== 6) reassembler.receive(seqno, block(seqno), 0)
    drain()
    if (seqno === 262) expect(chunks).toHaveLength(1)
  }
  expect(chunks).toHaveLength(66)
  expect(blockAt(chunks[1], 2).every((byte) => byte === 0)).toBe(true)
  expect(blockAt(chunks[1], 3)).toEqual(Array.from(block(7)))
  expect(reassembler.stats).toMatchObject({ missing: 0, givenUp: 1 })
  expect(reassembler.finish()).toEqual([])
})

test('treats a block too far from the newest one to be a resend as a new stream', () => {
  const reassembler = new RemoteLogReassembler()
  for (let seqno = 0; seqno <= 300; seqno++) reassembler.receive(seqno, block(seqno), 0)
  expect(reassembler.receive(0, block(0), 0).status).toBe('restart')
  expect(reassembler.receive(300 + 256, block(0), 0).status).toBe('restart')
  expect(reassembler.receive(300 - 255, block(0), 0).status).toBe('duplicate')
})

test('treats block 0 after a silence as a new stream, but right away as a resend', () => {
  const reassembler = new RemoteLogReassembler({ restartSilenceMs: 3000 })
  for (let seqno = 0; seqno <= 10; seqno++) reassembler.receive(seqno, block(seqno), 1000)
  expect(reassembler.receive(0, block(0), 1500).status).toBe('duplicate')
  expect(reassembler.receive(0, block(0), 4500).status).toBe('restart')
})
