import { MAX_REMOTE_LOG_BLOCKS_IN_FLIGHT, REMOTE_LOG_BLOCK_BYTES } from './blocks'

/**
 * Tuning of the reassembler; every field has a default.
 */
export interface RemoteLogReassemblerOptions {
  /**
   * Blocks per chunk handed out by takeCompletedChunk; the default makes 200 KiB chunks
   */
  chunkBlocks: number
  /**
   * Least time between two NACKs of the same missing block
   */
  nackIntervalMs: number
  /**
   * How long a missing block is asked for before it is given up and left zero-filled
   */
  giveUpAfterMs: number
  /**
   * Silence after which block 0 arriving again means the vehicle started a new stream, not a resend
   */
  restartSilenceMs: number
}

/**
 * Counters of the log being reassembled.
 */
export interface RemoteLogReassemblerStats {
  /**
   * Distinct blocks received
   */
  blocks: number
  /**
   * Log bytes received, without the zero-filled holes
   */
  bytes: number
  /**
   * Blocks received more than once
   */
  duplicates: number
  /**
   * Blocks known to be missing that may still arrive
   */
  missing: number
  /**
   * Missing blocks written as zeros because they can no longer arrive
   */
  givenUp: number
}

/**
 * What became of a received block.
 */
export interface RemoteLogReceiveResult {
  /**
   * 'stored' and 'duplicate' blocks must be acknowledged. 'restart' means the block belongs to a new stream: it was
   * not stored, and the caller should finish this log and give the block to a fresh reassembler.
   */
  status: 'stored' | 'duplicate' | 'restart'
  /**
   * Blocks first found missing by this one, to NACK right away
   */
  newlyMissing: readonly number[]
}

/**
 * A missing block and when it was asked for.
 */
interface MissingBlock {
  /**
   * When the block was found missing
   */
  sinceMs: number
  /**
   * When it was last NACKed
   */
  lastNackMs: number
}

/**
 * Part of the log being filled.
 */
interface OpenChunk {
  /**
   * The chunk's bytes, holes left as zeros
   */
  bytes: Uint8Array
  /**
   * 1 for each block already written
   */
  received: Uint8Array
  /**
   * How many blocks are already written
   */
  receivedCount: number
}

const noBlocks: readonly number[] = Object.freeze([])

export const defaultRemoteLogReassemblerOptions: RemoteLogReassemblerOptions = {
  chunkBlocks: 1024,
  nackIntervalMs: 100,
  giveUpAfterMs: 60_000,
  restartSilenceMs: 3000,
}

/**
 * Puts the blocks of one streamed dataflash log back in order, tracks the missing ones, and hands the log out as
 * consecutive chunks so a long log never has to sit in memory whole.
 */
export class RemoteLogReassembler {
  private options: RemoteLogReassemblerOptions
  private chunks = new Map<number, OpenChunk>()
  private missing = new Map<number, MissingBlock>()
  // Every block below this one belongs to a chunk that was already handed out
  private handedOutBlocks = 0
  private highestSeqno = -1
  private lastBlockAtMs = 0
  private counters = { blocks: 0, duplicates: 0, givenUp: 0 }

  /**
   * @param {Partial<RemoteLogReassemblerOptions>} options - Overrides of the default tuning
   */
  constructor(options: Partial<RemoteLogReassemblerOptions> = {}) {
    this.options = { ...defaultRemoteLogReassemblerOptions, ...options }
  }

  /**
   * Whether any block was received.
   * @returns {boolean}
   */
  get hasData(): boolean {
    return this.highestSeqno >= 0
  }

  /**
   * Current counters.
   * @returns {RemoteLogReassemblerStats}
   */
  get stats(): RemoteLogReassemblerStats {
    const { blocks, duplicates, givenUp } = this.counters
    return { blocks, bytes: blocks * REMOTE_LOG_BLOCK_BYTES, duplicates, missing: this.missing.size, givenUp }
  }

  /**
   * Take a block in.
   * @param {number} seqno - Block number
   * @param {Uint8Array} data - The block's 200 bytes, copied
   * @param {number} nowMs - Current time
   * @returns {RemoteLogReceiveResult}
   */
  receive(seqno: number, data: Uint8Array, nowMs: number): RemoteLogReceiveResult {
    if (this.isNewStream(seqno, nowMs)) return { status: 'restart', newlyMissing: noBlocks }
    this.lastBlockAtMs = nowMs

    if (this.isReceived(seqno)) {
      this.counters.duplicates++
      return { status: 'duplicate', newlyMissing: noBlocks }
    }

    const { chunkBlocks } = this.options
    const chunkIndex = Math.floor(seqno / chunkBlocks)
    let chunk = this.chunks.get(chunkIndex)
    if (!chunk) {
      chunk = this.newChunk()
      this.chunks.set(chunkIndex, chunk)
    }
    const blockInChunk = seqno - chunkIndex * chunkBlocks
    chunk.bytes.set(data.subarray(0, REMOTE_LOG_BLOCK_BYTES), blockInChunk * REMOTE_LOG_BLOCK_BYTES)
    chunk.received[blockInChunk] = 1
    chunk.receivedCount++
    this.counters.blocks++
    this.missing.delete(seqno)

    let newlyMissing = noBlocks
    if (seqno > this.highestSeqno + 1) {
      const gap: number[] = []
      for (let block = Math.max(this.highestSeqno + 1, this.handedOutBlocks); block < seqno; block++) {
        this.missing.set(block, { sinceMs: nowMs, lastNackMs: nowMs })
        gap.push(block)
      }
      newlyMissing = gap
    }
    this.highestSeqno = Math.max(this.highestSeqno, seqno)
    return { status: 'stored', newlyMissing }
  }

  /**
   * Missing blocks due to be NACKed again. Blocks asked for longer than giveUpAfterMs are no longer returned.
   * @param {number} nowMs - Current time
   * @param {number} limit - Most blocks to return, the oldest first
   * @returns {number[]}
   */
  takeNacks(nowMs: number, limit = Infinity): number[] {
    const due: number[] = []
    for (const [seqno, block] of this.missing) {
      if (due.length >= limit) break
      if (nowMs - block.sinceMs >= this.options.giveUpAfterMs) continue
      if (nowMs - block.lastNackMs < this.options.nackIntervalMs) continue
      block.lastNackMs = nowMs
      due.push(seqno)
    }
    return due
  }

  /**
   * Hand out the next chunk of the log once no block of it can still arrive: it is complete, or it lies further
   * behind the newest block than the vehicle can still be resending. Call until it returns undefined.
   * @returns {Uint8Array | undefined} The chunk's bytes, holes zero-filled
   */
  takeCompletedChunk(): Uint8Array | undefined {
    const { chunkBlocks } = this.options
    const chunkIndex = this.handedOutBlocks / chunkBlocks
    const lastBlock = this.handedOutBlocks + chunkBlocks - 1
    const chunk = this.chunks.get(chunkIndex)
    const isComplete = chunk?.receivedCount === chunkBlocks
    if (!isComplete && this.highestSeqno - lastBlock <= MAX_REMOTE_LOG_BLOCKS_IN_FLIGHT) return undefined
    return this.handOut(chunkIndex, chunkBlocks)
  }

  /**
   * Hand out whatever is left of the log, up to its newest block, holes zero-filled. The reassembler is spent after.
   * @returns {Uint8Array[]} The remaining chunks, in order
   */
  finish(): Uint8Array[] {
    const remaining: Uint8Array[] = []
    const { chunkBlocks } = this.options
    while (this.handedOutBlocks <= this.highestSeqno) {
      const blocks = Math.min(chunkBlocks, this.highestSeqno + 1 - this.handedOutBlocks)
      const bytes = this.handOut(this.handedOutBlocks / chunkBlocks, blocks)
      remaining.push(bytes.subarray(0, blocks * REMOTE_LOG_BLOCK_BYTES))
    }
    return remaining
  }

  /**
   * Release the next chunk, counting its holes as given up.
   * @param {number} chunkIndex - Index of the next chunk
   * @param {number} blocks - Blocks of the chunk that belong to the log, fewer than a chunk only at its end
   * @returns {Uint8Array} The chunk's bytes
   */
  private handOut(chunkIndex: number, blocks: number): Uint8Array {
    const chunk = this.chunks.get(chunkIndex) ?? this.newChunk()
    this.chunks.delete(chunkIndex)
    const firstBlock = this.handedOutBlocks
    this.counters.givenUp += blocks - chunk.received.subarray(0, blocks).reduce((sum, value) => sum + value, 0)
    for (let block = firstBlock; block < firstBlock + this.options.chunkBlocks; block++) this.missing.delete(block)
    this.handedOutBlocks = firstBlock + this.options.chunkBlocks
    return chunk.bytes
  }

  /**
   * An empty chunk, zero-filled.
   * @returns {OpenChunk}
   */
  private newChunk(): OpenChunk {
    const { chunkBlocks } = this.options
    return {
      bytes: new Uint8Array(chunkBlocks * REMOTE_LOG_BLOCK_BYTES),
      received: new Uint8Array(chunkBlocks),
      receivedCount: 0,
    }
  }

  /**
   * Whether a block was already received, counting every block of the chunks handed out.
   * @param {number} seqno - Block number
   * @returns {boolean}
   */
  private isReceived(seqno: number): boolean {
    if (seqno < this.handedOutBlocks) return true
    const { chunkBlocks } = this.options
    const chunkIndex = Math.floor(seqno / chunkBlocks)
    return this.chunks.get(chunkIndex)?.received[seqno - chunkIndex * chunkBlocks] === 1
  }

  /**
   * Whether a block can only come from a stream the vehicle restarted.
   * @param {number} seqno - Block number
   * @param {number} nowMs - Current time
   * @returns {boolean}
   */
  private isNewStream(seqno: number, nowMs: number): boolean {
    if (!this.hasData) return false
    if (Math.abs(seqno - this.highestSeqno) > MAX_REMOTE_LOG_BLOCKS_IN_FLIGHT) return true
    // ponytail: a resend of block 0 whose ACK was lost just before a silence this long also reads as a new stream,
    // splitting the log in two. Tell them apart by the blocks that follow if that ever shows up.
    return seqno === 0 && this.isReceived(0) && nowMs - this.lastBlockAtMs >= this.options.restartSilenceMs
  }
}
