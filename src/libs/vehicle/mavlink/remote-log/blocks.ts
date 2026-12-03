import { Signal } from '@/libs/signal'

/** MAVLink message id of REMOTE_LOG_DATA_BLOCK. */
export const REMOTE_LOG_DATA_BLOCK_ID = 184

/** Bytes of log data carried by every block; block N holds the log bytes at offset N * 200. */
export const REMOTE_LOG_BLOCK_BYTES = 200

/** MAV_COMP_ID_LOG, the component ArduPilot sends the blocks from. */
export const REMOTE_LOG_COMPONENT_ID = 155

/** Block number that, acknowledged, asks the vehicle to start streaming (MAV_REMOTE_LOG_DATA_BLOCK_START). */
export const REMOTE_LOG_START_SEQNO = 2147483646

/** Block number that, acknowledged, asks the vehicle to stop streaming (MAV_REMOTE_LOG_DATA_BLOCK_STOP). */
export const REMOTE_LOG_STOP_SEQNO = 2147483645

// ArduPilot counts its block pool in a uint8_t and frees a block only once it is acknowledged, so a block more than
// this far from the highest one received can not be a resend of the same stream.
export const MAX_REMOTE_LOG_BLOCKS_IN_FLIGHT = 255

/**
 * A REMOTE_LOG_DATA_BLOCK as received, from raw bytes or from mavlink2rest JSON.
 */
export interface RemoteLogBlock {
  /**
   * System that sent the block
   */
  systemId: number
  /**
   * Component that sent the block
   */
  componentId: number
  /**
   * System the block is addressed to
   */
  targetSystem: number
  /**
   * Component the block is addressed to
   */
  targetComponent: number
  /**
   * Block number in the vehicle's log stream
   */
  seqno: number
  /**
   * The block's 200 log bytes, zero-padded when the frame arrived truncated
   */
  data: Uint8Array
}

/** Every REMOTE_LOG_DATA_BLOCK received on the main connection, whatever its source or address. */
export const remoteLogDataBlocks = new Signal<RemoteLogBlock>()
