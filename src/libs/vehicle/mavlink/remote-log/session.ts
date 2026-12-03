import {
  type RemoteLogBlock,
  MAX_REMOTE_LOG_BLOCKS_IN_FLIGHT,
  REMOTE_LOG_COMPONENT_ID,
  REMOTE_LOG_START_SEQNO,
  REMOTE_LOG_STOP_SEQNO,
} from './blocks'
import { type RemoteLogReassemblerOptions, type RemoteLogReassemblerStats, RemoteLogReassembler } from './reassembler'

/**
 * Where the capture stands: off, asking the vehicle to stream, receiving blocks, or telling the vehicle to stop.
 */
export type RemoteLogSessionState = 'idle' | 'requesting' | 'streaming' | 'stopping'

/**
 * Snapshot of the capture, for display.
 */
export interface RemoteLogSessionStats extends RemoteLogReassemblerStats {
  /**
   * Where the capture stands
   */
  state: RemoteLogSessionState
  /**
   * Log bytes received per second since the previous snapshot
   */
  bytesPerSecond: number
}

/**
 * What the session needs from its host.
 */
export interface RemoteLogSessionOptions {
  /**
   * System id this ground station sends from, the one the vehicle addresses the blocks to
   */
  ownSystemId: number
  /**
   * Component id this ground station sends from
   */
  ownComponentId: number
  /**
   * System id of the vehicle to capture, undefined while none is connected
   */
  getVehicleSystemId: () => number | undefined
  /**
   * Whether the link can deliver the blocks, so asking the vehicle to stream is worth it. Always by default
   */
  canRequestStream?: () => boolean
  /**
   * Sends a REMOTE_LOG_BLOCK_STATUS
   */
  send: (targetSystem: number, targetComponent: number, seqno: number, ack: boolean) => void
  /**
   * A new log started; its chunks and its end follow
   */
  onLogStarted: () => void
  /**
   * The next consecutive bytes of the current log
   */
  onChunk: (bytes: Uint8Array) => void
  /**
   * The current log ended, every chunk of it was given
   */
  onLogFinished: (stats: RemoteLogReassemblerStats) => void
  /**
   * A new snapshot of the capture, about once a second while enabled
   */
  onStats: (stats: RemoteLogSessionStats) => void
  /**
   * Current time in milliseconds, Date.now by default
   */
  now?: () => number
  /**
   * Overrides of the reassembler tuning
   */
  reassembler?: Partial<RemoteLogReassemblerOptions>
}

const TICK_MS = 100
const START_INTERVAL_MS = 1000
const STOP_INTERVAL_MS = 1000
const STATS_INTERVAL_MS = 1000
// The vehicle keeps streaming while it has data, and drops a client after 10 s without ACKs
const DATA_TIMEOUT_MS = 3000
const IDLE_FINISH_MS = 30_000
const STOP_REPEATS = 3
const MAX_NACKS_PER_TICK = 20

/**
 * Drives ArduPilot's dataflash-over-MAVLink protocol: asks the vehicle to stream its log, acknowledges each block,
 * NACKs the missing ones, and hands the reassembled log to its host. Has no timers of its own while idle.
 */
export class RemoteLogSession {
  private options: RemoteLogSessionOptions
  private now: () => number
  private currentState: RemoteLogSessionState = 'idle'
  private timer: ReturnType<typeof setInterval> | undefined
  private reassembler: RemoteLogReassembler | undefined
  private lastBlockAtMs = -Infinity
  private lastStartAtMs = -Infinity
  private lastStopAtMs = -Infinity
  private lastStatsAtMs = 0
  private bytesAtLastStats = 0
  private stopsLeft = 0

  /**
   * @param {RemoteLogSessionOptions} options - Host callbacks and identities
   */
  constructor(options: RemoteLogSessionOptions) {
    this.options = options
    this.now = options.now ?? Date.now
  }

  /**
   * Where the capture stands.
   * @returns {RemoteLogSessionState}
   */
  get state(): RemoteLogSessionState {
    return this.currentState
  }

  /**
   * Start asking the vehicle for its log.
   */
  enable(): void {
    if (this.currentState === 'requesting' || this.currentState === 'streaming') return
    this.currentState = 'requesting'
    this.lastStartAtMs = -Infinity
    this.lastStatsAtMs = -Infinity
    this.timer ??= setInterval(() => this.tick(), TICK_MS)
    this.tick()
  }

  /**
   * Tell the vehicle to stop and finish the current log.
   */
  disable(): void {
    if (this.currentState === 'idle' || this.currentState === 'stopping') return
    this.finishLog()
    this.currentState = 'stopping'
    this.stopsLeft = STOP_REPEATS
    this.tick()
  }

  /**
   * Take in a REMOTE_LOG_DATA_BLOCK from any source; blocks not meant for this capture are ignored.
   * @param {RemoteLogBlock} block - The received block
   */
  handleBlock(block: RemoteLogBlock): void {
    if (this.currentState === 'idle' || !this.isForUs(block)) return
    const nowMs = this.now()
    this.lastBlockAtMs = nowMs
    if (this.currentState === 'stopping') {
      this.sendStop(block.systemId, nowMs)
      return
    }

    let result = this.reassembler?.receive(block.seqno, block.data, nowMs)
    if (result?.status === 'restart') {
      this.finishLog()
      result = undefined
    }
    if (!this.reassembler) {
      // Joining a stream another session started leaves its beginning, with the message formats, out of reach, so
      // the vehicle is stopped and asked again to restart from block 0.
      if (block.seqno > MAX_REMOTE_LOG_BLOCKS_IN_FLIGHT) {
        this.sendStop(block.systemId, nowMs)
        return
      }
      this.reassembler = new RemoteLogReassembler(this.options.reassembler)
      this.options.onLogStarted()
    }
    result ??= this.reassembler.receive(block.seqno, block.data, nowMs)
    this.currentState = 'streaming'

    this.options.send(block.systemId, block.componentId, block.seqno, true)
    for (const seqno of result.newlyMissing) this.options.send(block.systemId, block.componentId, seqno, false)
    for (let chunk = this.reassembler.takeCompletedChunk(); chunk; chunk = this.reassembler.takeCompletedChunk()) {
      this.options.onChunk(chunk)
    }
  }

  /**
   * Periodic work: START requests, NACK retries, STOP repeats, idle timeout and stats. Run by the session's own
   * timer while enabled, public so tests can drive it.
   */
  tick(): void {
    const nowMs = this.now()
    const vehicleSystemId = this.options.getVehicleSystemId()

    if (this.currentState === 'stopping') {
      this.continueStopping(nowMs, vehicleSystemId)
      return
    }

    const silenceMs = nowMs - this.lastBlockAtMs
    if (this.currentState === 'streaming' && silenceMs >= DATA_TIMEOUT_MS) this.currentState = 'requesting'
    if (this.reassembler && silenceMs >= IDLE_FINISH_MS) this.finishLog()
    if (this.currentState === 'requesting') this.requestStreamIfDue(nowMs, silenceMs, vehicleSystemId)

    if (this.reassembler && vehicleSystemId !== undefined) {
      for (const seqno of this.reassembler.takeNacks(nowMs, MAX_NACKS_PER_TICK)) {
        this.options.send(vehicleSystemId, REMOTE_LOG_COMPONENT_ID, seqno, false)
      }
    }

    if (nowMs - this.lastStatsAtMs >= STATS_INTERVAL_MS) this.emitStats(nowMs)
  }

  /**
   * Send the next of the STOP repeats, going idle after the last one.
   * @param {number} nowMs - Current time
   * @param {number | undefined} vehicleSystemId - System of the vehicle, if connected
   */
  private continueStopping(nowMs: number, vehicleSystemId: number | undefined): void {
    if (vehicleSystemId !== undefined) {
      this.options.send(vehicleSystemId, REMOTE_LOG_COMPONENT_ID, REMOTE_LOG_STOP_SEQNO, true)
    }
    if (--this.stopsLeft > 0) return
    this.currentState = 'idle'
    clearInterval(this.timer)
    this.timer = undefined
    this.emitStats(nowMs)
  }

  /**
   * Send a START when one is due, at most once a second.
   * @param {number} nowMs - Current time
   * @param {number} silenceMs - Time since the last block
   * @param {number | undefined} vehicleSystemId - System of the vehicle, if connected
   */
  private requestStreamIfDue(nowMs: number, silenceMs: number, vehicleSystemId: number | undefined): void {
    // Waiting for a stopped stream to go quiet keeps its last blocks from reading as a stream to stop again
    if (silenceMs < START_INTERVAL_MS || nowMs - this.lastStartAtMs < START_INTERVAL_MS) return
    if (vehicleSystemId === undefined || !(this.options.canRequestStream?.() ?? true)) return
    this.options.send(vehicleSystemId, REMOTE_LOG_COMPONENT_ID, REMOTE_LOG_START_SEQNO, true)
    this.lastStartAtMs = nowMs
  }

  /**
   * Whether a block comes from the vehicle's logger and is addressed to this ground station.
   * @param {RemoteLogBlock} block - The received block
   * @returns {boolean}
   */
  private isForUs(block: RemoteLogBlock): boolean {
    return (
      block.targetSystem === this.options.ownSystemId &&
      block.targetComponent === this.options.ownComponentId &&
      block.componentId === REMOTE_LOG_COMPONENT_ID &&
      block.systemId === this.options.getVehicleSystemId()
    )
  }

  /**
   * Tell the vehicle to stop streaming, at most once a second.
   * @param {number} vehicleSystemId - System of the vehicle
   * @param {number} nowMs - Current time
   */
  private sendStop(vehicleSystemId: number, nowMs: number): void {
    if (nowMs - this.lastStopAtMs < STOP_INTERVAL_MS) return
    this.lastStopAtMs = nowMs
    this.options.send(vehicleSystemId, REMOTE_LOG_COMPONENT_ID, REMOTE_LOG_STOP_SEQNO, true)
  }

  /**
   * Hand out the rest of the current log, holes zero-filled, and end it.
   */
  private finishLog(): void {
    const reassembler = this.reassembler
    if (!reassembler) return
    this.reassembler = undefined
    reassembler.finish().forEach((chunk) => this.options.onChunk(chunk))
    this.options.onLogFinished(reassembler.stats)
    this.bytesAtLastStats = 0
  }

  /**
   * Report a snapshot, with the rate since the previous one.
   * @param {number} nowMs - Current time
   */
  private emitStats(nowMs: number): void {
    const stats = this.reassembler?.stats ?? { blocks: 0, bytes: 0, duplicates: 0, missing: 0, givenUp: 0 }
    const elapsedS = (nowMs - this.lastStatsAtMs) / 1000
    const bytesPerSecond = elapsedS > 0 ? Math.max(0, stats.bytes - this.bytesAtLastStats) / elapsedS : 0
    this.lastStatsAtMs = nowMs
    this.bytesAtLastStats = stats.bytes
    this.options.onStats({ ...stats, state: this.currentState, bytesPerSecond })
  }
}
