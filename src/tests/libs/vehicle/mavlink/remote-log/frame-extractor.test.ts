import { expect, test } from 'vitest'

import type { RemoteLogBlock } from '@/libs/vehicle/mavlink/remote-log/blocks'
import { RemoteLogFrameExtractor } from '@/libs/vehicle/mavlink/remote-log/frame-extractor'

import { concatBytes, frameV1, frameV2, x25 } from './frames'

// pymavlink's encoding of REMOTE_LOG_DATA_BLOCK(target 255/240, seqno 0x1234, data 1..100 then zeros) from 1/155,
// its trailing zeros stripped by MAVLink 2
const pymavlinkFrame =
  'fd6a000000019bb8000034120000fff00102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728' +
  '292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f505152535455565758595a5b5c5d5e5f60' +
  '61626364cee5'
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g)!.map((byte) => parseInt(byte, 16)))
const ascending = Array.from({ length: 100 }, (_, i) => i + 1)

const extract = (...chunks: Uint8Array[]): RemoteLogBlock[] => {
  const blocks: RemoteLogBlock[] = []
  const extractor = new RemoteLogFrameExtractor((block) => blocks.push(block))
  chunks.forEach((chunk) => extractor.push(chunk))
  return blocks
}

test('the test encoder matches the MCRF4XX check value and pymavlink', () => {
  expect(x25([...'123456789'].map((char) => char.charCodeAt(0)))).toBe(0x6f91)
  expect(frameV2({ seqno: 0x1234, data: ascending })).toEqual(hexBytes(pymavlinkFrame))
})

test('decodes a truncated MAVLink 2 frame, zero-padding its data', () => {
  const [block] = extract(hexBytes(pymavlinkFrame))
  expect(block).toMatchObject({ systemId: 1, componentId: 155, targetSystem: 255, targetComponent: 240, seqno: 0x1234 })
  expect(Array.from(block.data)).toEqual([...ascending, ...new Array(100).fill(0)])
})

test('decodes a MAVLink 1 frame', () => {
  const data = new Array(200).fill(7)
  const blocks = extract(frameV1({ seqno: 3_000_000, data, systemId: 2 }))
  expect(blocks).toHaveLength(1)
  expect(blocks[0]).toMatchObject({ systemId: 2, seqno: 3_000_000 })
  expect(Array.from(blocks[0].data)).toEqual(data)
})

test('reads seqno and targets out of payloads truncated into them', () => {
  const [onlyTargets, onlySeqno] = extract(
    frameV2({ seqno: 0 }),
    frameV2({ seqno: 5, targetSystem: 0, targetComponent: 0 })
  )
  expect(onlyTargets).toMatchObject({ seqno: 0, targetSystem: 255, targetComponent: 240 })
  expect(onlySeqno).toMatchObject({ seqno: 5, targetSystem: 0, targetComponent: 0 })
  expect(onlySeqno.data.every((byte) => byte === 0)).toBe(true)
})

test('completes frames split across chunks, even one byte at a time', () => {
  const stream = concatBytes(frameV2({ seqno: 1, data: ascending }), frameV1({ seqno: 2 }), frameV2({ seqno: 3 }))
  const blocks = extract(...Array.from(stream, (byte) => Uint8Array.of(byte)))
  expect(blocks.map((block) => block.seqno)).toEqual([1, 2, 3])
})

test('resyncs after garbage, including a false start that claims to be a block and overlaps a real one', () => {
  const real = frameV2({ seqno: 9, data: ascending })
  const falseStart = Uint8Array.of(0xfd, 206, 0, 0, 0, 1, 155, 184, 0, 0)
  const stream = concatBytes(Uint8Array.of(0, 0xfe, 0xfd, 1), falseStart, real, Uint8Array.of(0xfd, 0xfe), real)
  expect(extract(stream).map((block) => block.seqno)).toEqual([9, 9])
})

test('rejects a frame whose checksum does not match', () => {
  const corrupted = frameV2({ seqno: 4, data: ascending })
  corrupted[20] ^= 0x01
  expect(extract(corrupted)).toEqual([])
})

test('skips the signature of a signed frame', () => {
  const blocks = extract(concatBytes(frameV2({ seqno: 1, incompatFlags: 0x01 }), frameV2({ seqno: 2 })))
  expect(blocks.map((block) => block.seqno)).toEqual([1, 2])
})

test('ignores other messages and frames with unknown incompatibility flags', () => {
  const heartbeat = frameV2({ seqno: 1, messageId: 0, crcExtra: 50 })
  const heartbeatV1 = frameV1({ seqno: 1, messageId: 0, crcExtra: 50 })
  const unknownFlags = frameV2({ seqno: 2, incompatFlags: 0x02 })
  expect(extract(concatBytes(heartbeat, heartbeatV1, unknownFlags, frameV2({ seqno: 3 }))).map((b) => b.seqno)).toEqual(
    [3]
  )
})
