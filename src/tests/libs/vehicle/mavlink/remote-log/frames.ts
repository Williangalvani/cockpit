/**
 * Fields of a test frame; every one but seqno has a default.
 */
export interface TestFrame {
  /**
   * Block number
   */
  seqno: number
  /**
   * Log bytes, zero-padded to 200
   */
  data?: number[]
  /**
   * Sender system
   */
  systemId?: number
  /**
   * Sender component
   */
  componentId?: number
  /**
   * Addressed system
   */
  targetSystem?: number
  /**
   * Addressed component
   */
  targetComponent?: number
  /**
   * Message id, to build frames of other messages
   */
  messageId?: number
  /**
   * CRC_EXTRA of the message
   */
  crcExtra?: number
  /**
   * MAVLink 2 incompatibility flags; 0x01 appends a signature
   */
  incompatFlags?: number
}

export const x25 = (bytes: number[]): number => {
  let crc = 0xffff
  for (const byte of bytes) {
    let tmp = byte ^ (crc & 0xff)
    tmp = (tmp ^ (tmp << 4)) & 0xff
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff
  }
  return crc
}

const payload = (frame: TestFrame): number[] => {
  const bytes = new Array(206).fill(0)
  bytes.splice(0, 4, ...[0, 8, 16, 24].map((shift) => (frame.seqno >>> shift) & 0xff))
  bytes[4] = frame.targetSystem ?? 255
  bytes[5] = frame.targetComponent ?? 240
  bytes.splice(6, frame.data?.length ?? 0, ...(frame.data ?? []))
  return bytes.slice(0, 206)
}

export const frameV2 = (frame: TestFrame): Uint8Array => {
  const body = payload(frame)
  // MAVLink 2 strips trailing zero bytes from the payload, keeping at least one
  let length = body.length
  while (length > 1 && body[length - 1] === 0) length--
  const messageId = frame.messageId ?? 184
  const incompatFlags = frame.incompatFlags ?? 0
  const header = [length, incompatFlags, 0, 0, frame.systemId ?? 1, frame.componentId ?? 155]
  header.push(messageId & 0xff, (messageId >> 8) & 0xff, (messageId >> 16) & 0xff)
  const checked = [...header, ...body.slice(0, length)]
  const checksum = x25([...checked, frame.crcExtra ?? 159])
  const signature = incompatFlags & 0x01 ? new Array(13).fill(0xfd) : []
  return Uint8Array.from([0xfd, ...checked, checksum & 0xff, checksum >> 8, ...signature])
}

export const frameV1 = (frame: TestFrame): Uint8Array => {
  const checked = [206, 0, frame.systemId ?? 1, frame.componentId ?? 155, frame.messageId ?? 184, ...payload(frame)]
  const checksum = x25([...checked, frame.crcExtra ?? 159])
  return Uint8Array.from([0xfe, ...checked, checksum & 0xff, checksum >> 8])
}

export const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  parts.reduce((offset, part) => (bytes.set(part, offset), offset + part.length), 0)
  return bytes
}
