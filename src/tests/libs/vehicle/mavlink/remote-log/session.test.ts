import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import {
  type RemoteLogBlock,
  REMOTE_LOG_START_SEQNO,
  REMOTE_LOG_STOP_SEQNO,
} from '@/libs/vehicle/mavlink/remote-log/blocks'
import type { RemoteLogReassemblerStats } from '@/libs/vehicle/mavlink/remote-log/reassembler'
import { type RemoteLogSessionStats, RemoteLogSession } from '@/libs/vehicle/mavlink/remote-log/session'

type Sent = [targetSystem: number, targetComponent: number, seqno: number, ack: boolean]

let sent: Sent[]
let vehicleSystemId: number | undefined
let canRequestStream: boolean
let logsStarted: number
let chunks: Uint8Array[]
let finished: RemoteLogReassemblerStats[]
let stats: RemoteLogSessionStats[]
let session: RemoteLogSession

const starts = (): Sent[] => sent.filter(([, , seqno]) => seqno === REMOTE_LOG_START_SEQNO)
const stops = (): Sent[] => sent.filter(([, , seqno]) => seqno === REMOTE_LOG_STOP_SEQNO)
const blockStatuses = (): Sent[] => sent.filter(([, , seqno]) => seqno < REMOTE_LOG_STOP_SEQNO)

const block = (seqno: number, fields: Partial<RemoteLogBlock> = {}): RemoteLogBlock => ({
  systemId: 1,
  componentId: 155,
  targetSystem: 255,
  targetComponent: 240,
  seqno,
  data: new Uint8Array(200).fill(seqno + 1),
  ...fields,
})

beforeEach(() => {
  vi.useFakeTimers()
  sent = []
  vehicleSystemId = 1
  canRequestStream = true
  logsStarted = 0
  chunks = []
  finished = []
  stats = []
  session = new RemoteLogSession({
    ownSystemId: 255,
    ownComponentId: 240,
    getVehicleSystemId: () => vehicleSystemId,
    canRequestStream: () => canRequestStream,
    send: (...args) => sent.push(args),
    onLogStarted: () => logsStarted++,
    onChunk: (bytes) => chunks.push(bytes),
    onLogFinished: (logStats) => finished.push(logStats),
    onStats: (value) => stats.push(value),
  })
})

afterEach(() => {
  session.disable()
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
})

test('asks the vehicle to stream once a second, only while a vehicle that can deliver is connected', () => {
  vehicleSystemId = undefined
  session.enable()
  vi.advanceTimersByTime(1500)
  expect(starts()).toEqual([])

  vehicleSystemId = 1
  vi.advanceTimersByTime(100)
  expect(starts()).toEqual([[1, 155, REMOTE_LOG_START_SEQNO, true]])
  vi.advanceTimersByTime(900)
  expect(starts()).toHaveLength(1)
  vi.advanceTimersByTime(100)
  expect(starts()).toHaveLength(2)

  canRequestStream = false
  vi.advanceTimersByTime(3000)
  expect(starts()).toHaveLength(2)
  expect(session.state).toBe('requesting')
})

test('acknowledges every block to its sender, and asks again only once the data stops', () => {
  session.enable()
  for (let seqno = 0; seqno < 20; seqno++) {
    session.handleBlock(block(seqno))
    vi.advanceTimersByTime(100)
  }
  expect(blockStatuses()).toEqual(Array.from({ length: 20 }, (_, seqno) => [1, 155, seqno, true]))
  expect(starts()).toHaveLength(1)
  expect(session.state).toBe('streaming')
  expect(logsStarted).toBe(1)

  vi.advanceTimersByTime(3000)
  expect(session.state).toBe('requesting')
  expect(starts()).toHaveLength(2)
})

test('ignores blocks for another ground station or from another system or component', () => {
  session.enable()
  session.handleBlock(block(0, { targetSystem: 254 }))
  session.handleBlock(block(0, { targetComponent: 190 }))
  session.handleBlock(block(0, { systemId: 2 }))
  session.handleBlock(block(0, { componentId: 1 }))
  expect(blockStatuses()).toEqual([])
  expect(logsStarted).toBe(0)
  expect(session.state).toBe('requesting')
})

test('NACKs a gap right away, then again while it stays missing', () => {
  session.enable()
  session.handleBlock(block(0))
  session.handleBlock(block(3))
  expect(blockStatuses()).toEqual([
    [1, 155, 0, true],
    [1, 155, 3, true],
    [1, 155, 1, false],
    [1, 155, 2, false],
  ])
  vi.advanceTimersByTime(100)
  expect(blockStatuses().slice(4)).toEqual([
    [1, 155, 1, false],
    [1, 155, 2, false],
  ])
  session.handleBlock(block(1))
  session.handleBlock(block(2))
  vi.advanceTimersByTime(500)
  expect(blockStatuses().filter(([, , , ack]) => !ack)).toHaveLength(4)
})

test('on disable, finishes the log and tells the vehicle to stop a few times', () => {
  session.enable()
  ;[0, 1, 2].forEach((seqno) => session.handleBlock(block(seqno)))
  session.disable()
  expect(finished).toEqual([{ blocks: 3, bytes: 600, duplicates: 0, missing: 0, givenUp: 0 }])
  expect(chunks.reduce((total, chunk) => total + chunk.length, 0)).toBe(600)
  expect(session.state).toBe('stopping')

  vi.advanceTimersByTime(1000)
  expect(stops()).toEqual(new Array(3).fill([1, 155, REMOTE_LOG_STOP_SEQNO, true]))
  expect(session.state).toBe('idle')
  expect(vi.getTimerCount()).toBe(0)
  expect(stats.at(-1)?.state).toBe('idle')
})

test('finishes the log after a long silence and keeps asking for the next one', () => {
  session.enable()
  session.handleBlock(block(0))
  vi.advanceTimersByTime(29_000)
  expect(finished).toEqual([])
  vi.advanceTimersByTime(1000)
  expect(finished).toHaveLength(1)
  expect(session.state).toBe('requesting')
})

test('stops a stream joined midway and asks for a fresh one once it went quiet', () => {
  session.enable()
  const startsBefore = starts().length
  for (let seqno = 5000; seqno < 5005; seqno++) {
    session.handleBlock(block(seqno))
    vi.advanceTimersByTime(100)
  }
  expect(stops()).toHaveLength(1)
  expect(blockStatuses()).toEqual([])
  expect(logsStarted).toBe(0)
  expect(starts()).toHaveLength(startsBefore)

  vi.advanceTimersByTime(1000)
  expect(starts()).toHaveLength(startsBefore + 1)
})

test('starts a new log when the vehicle restarts its stream', () => {
  session.enable()
  ;[0, 1, 2].forEach((seqno) => session.handleBlock(block(seqno)))
  vi.advanceTimersByTime(3000)
  session.handleBlock(block(0))
  expect(finished).toHaveLength(1)
  expect(logsStarted).toBe(2)
  expect(blockStatuses().at(-1)).toEqual([1, 155, 0, true])
})

test('reports stats about once a second', () => {
  session.enable()
  for (let seqno = 0; seqno < 30; seqno++) {
    session.handleBlock(block(seqno))
    vi.advanceTimersByTime(100)
  }
  expect(stats.length).toBeGreaterThanOrEqual(3)
  expect(stats.length).toBeLessThanOrEqual(4)
  expect(stats.at(-1)).toMatchObject({ state: 'streaming', blocks: 30, bytesPerSecond: 2000 })
})
