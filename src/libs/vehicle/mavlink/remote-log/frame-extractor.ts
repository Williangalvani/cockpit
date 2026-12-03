import { type RemoteLogBlock, REMOTE_LOG_BLOCK_BYTES, REMOTE_LOG_DATA_BLOCK_ID } from './blocks'

const STX_V1 = 0xfe
const STX_V2 = 0xfd
const V1_HEADER_BYTES = 6
const V2_HEADER_BYTES = 10
const CHECKSUM_BYTES = 2
const SIGNATURE_BYTES = 13
const INCOMPAT_FLAG_SIGNED = 0x01
const CRC_EXTRA = 159
// seqno (u32), target_system (u8), target_component (u8), data (u8[200]), in wire order
const PAYLOAD_BYTES = 4 + 1 + 1 + REMOTE_LOG_BLOCK_BYTES
const DATA_OFFSET = 6

const NOT_A_BLOCK = 0
const NEEDS_MORE_BYTES = -1

const crcX25 = (bytes: Uint8Array, start: number, end: number): number => {
  let crc = 0xffff
  for (let i = start; i <= end; i++) {
    // The last byte folded in is CRC_EXTRA, which is not on the wire
    let tmp = (i === end ? CRC_EXTRA : bytes[i]) ^ (crc & 0xff)
    tmp = (tmp ^ (tmp << 4)) & 0xff
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff
  }
  return crc
}

/**
 * Finds the REMOTE_LOG_DATA_BLOCK frames in a raw MAVLink byte stream, which mavlink2rest can not decode since its
 * dialect types the block number as an enum. Every other message is left to the regular decoder.
 */
export class RemoteLogFrameExtractor {
  private pending = new Uint8Array(0)
  private onBlock: (block: RemoteLogBlock) => void

  /**
   * @param {(block: RemoteLogBlock) => void} onBlock - Receives each valid block, in stream order
   */
  constructor(onBlock: (block: RemoteLogBlock) => void) {
    this.onBlock = onBlock
  }

  /**
   * Scan the next bytes of the stream. A frame split across calls is completed by the following call.
   * @param {Uint8Array} chunk - Raw bytes, may start or end mid-frame
   */
  push(chunk: Uint8Array): void {
    let bytes = chunk
    if (this.pending.length > 0) {
      bytes = new Uint8Array(this.pending.length + chunk.length)
      bytes.set(this.pending)
      bytes.set(chunk, this.pending.length)
      this.pending = new Uint8Array(0)
    }

    let i = 0
    while (i < bytes.length) {
      const stx = bytes[i]
      if (stx !== STX_V1 && stx !== STX_V2) {
        i++
        continue
      }
      const consumed = stx === STX_V2 ? this.tryV2(bytes, i) : this.tryV1(bytes, i)
      if (consumed === NEEDS_MORE_BYTES) {
        // Bounded by the largest frame, since the frame length is known whenever more bytes are awaited
        this.pending = bytes.slice(i)
        return
      }
      // A start byte that is not a valid block may still precede one, so only a valid frame is skipped whole
      i += consumed === NOT_A_BLOCK ? 1 : consumed
    }
  }

  /**
   * Decode the MAVLink 2 frame that may start at a start byte.
   * @param {Uint8Array} bytes - Bytes being scanned
   * @param {number} start - Index of the start byte
   * @returns {number} Length of the block frame emitted, NOT_A_BLOCK, or NEEDS_MORE_BYTES
   */
  private tryV2(bytes: Uint8Array, start: number): number {
    if (bytes.length - start < V2_HEADER_BYTES) return NEEDS_MORE_BYTES
    const length = bytes[start + 1]
    const incompatFlags = bytes[start + 2]
    const messageId = bytes[start + 7] | (bytes[start + 8] << 8) | (bytes[start + 9] << 16)
    if (messageId !== REMOTE_LOG_DATA_BLOCK_ID) return NOT_A_BLOCK
    // MAVLink 2 strips trailing zero bytes from the payload but always keeps at least one
    if (length === 0 || length > PAYLOAD_BYTES || (incompatFlags & ~INCOMPAT_FLAG_SIGNED) !== 0) return NOT_A_BLOCK
    const signature = incompatFlags & INCOMPAT_FLAG_SIGNED ? SIGNATURE_BYTES : 0
    const frameBytes = V2_HEADER_BYTES + length + CHECKSUM_BYTES + signature
    if (bytes.length - start < frameBytes) return NEEDS_MORE_BYTES
    if (!this.checksumMatches(bytes, start, V2_HEADER_BYTES + length)) return NOT_A_BLOCK
    this.emit(bytes, start + V2_HEADER_BYTES, length, bytes[start + 5], bytes[start + 6])
    return frameBytes
  }

  /**
   * Decode the MAVLink 1 frame that may start at a start byte.
   * @param {Uint8Array} bytes - Bytes being scanned
   * @param {number} start - Index of the start byte
   * @returns {number} Length of the block frame emitted, NOT_A_BLOCK, or NEEDS_MORE_BYTES
   */
  private tryV1(bytes: Uint8Array, start: number): number {
    if (bytes.length - start < V1_HEADER_BYTES) return NEEDS_MORE_BYTES
    if (bytes[start + 5] !== REMOTE_LOG_DATA_BLOCK_ID || bytes[start + 1] !== PAYLOAD_BYTES) return NOT_A_BLOCK
    const frameBytes = V1_HEADER_BYTES + PAYLOAD_BYTES + CHECKSUM_BYTES
    if (bytes.length - start < frameBytes) return NEEDS_MORE_BYTES
    if (!this.checksumMatches(bytes, start, V1_HEADER_BYTES + PAYLOAD_BYTES)) return NOT_A_BLOCK
    this.emit(bytes, start + V1_HEADER_BYTES, PAYLOAD_BYTES, bytes[start + 3], bytes[start + 4])
    return frameBytes
  }

  /**
   * Check a frame's checksum, which covers everything after the start byte up to the end of the payload.
   * @param {Uint8Array} bytes - Bytes being scanned
   * @param {number} start - Index of the start byte
   * @param {number} checkedEnd - Offset of the checksum from the start byte
   * @returns {boolean}
   */
  private checksumMatches(bytes: Uint8Array, start: number, checkedEnd: number): boolean {
    const end = start + checkedEnd
    return crcX25(bytes, start + 1, end) === (bytes[end] | (bytes[end + 1] << 8))
  }

  /**
   * Hand a validated block on, reading the bytes a truncated payload left out as zeros.
   * @param {Uint8Array} bytes - Bytes being scanned
   * @param {number} payloadStart - Index of the payload's first byte
   * @param {number} length - Payload bytes on the wire
   * @param {number} systemId - Sender system
   * @param {number} componentId - Sender component
   */
  private emit(bytes: Uint8Array, payloadStart: number, length: number, systemId: number, componentId: number): void {
    const payloadByte = (offset: number): number => (offset < length ? bytes[payloadStart + offset] : 0)
    const data = new Uint8Array(REMOTE_LOG_BLOCK_BYTES)
    if (length > DATA_OFFSET) data.set(bytes.subarray(payloadStart + DATA_OFFSET, payloadStart + length))
    this.onBlock({
      systemId,
      componentId,
      seqno: (payloadByte(0) | (payloadByte(1) << 8) | (payloadByte(2) << 16) | (payloadByte(3) << 24)) >>> 0,
      targetSystem: payloadByte(4),
      targetComponent: payloadByte(5),
      data,
    })
  }
}
