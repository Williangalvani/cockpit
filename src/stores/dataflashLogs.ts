import { useStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { msgid, ngettext, t } from 'ttag'
import { ref, shallowRef, watch } from 'vue'

import { openSnackbar } from '@/composables/snackbar'
import { GCS_COMPONENT_ID, GCS_SYSTEM_ID, sendMavlinkMessage } from '@/libs/communication/mavlink'
import * as Connection from '@/libs/connection/connection'
import { ConnectionManager } from '@/libs/connection/connection-manager'
import type { Message as MavMessage } from '@/libs/connection/m2r/messages/mavlink2rest'
import { MAVLinkType, MavRemoteLogDataBlockStatuses } from '@/libs/connection/m2r/messages/mavlink2rest-enum'
import {
  type DataflashLogRecording,
  acquireDataflashCaptureLock,
  listDataflashLogs,
  recoverInterruptedDataflashLogs,
  startDataflashLogRecording,
} from '@/libs/dataflash-log-storage'
import { messageFromError } from '@/libs/utils'
import { remoteLogDataBlocks } from '@/libs/vehicle/mavlink/remote-log/blocks'
import { type RemoteLogSessionStats, RemoteLogSession } from '@/libs/vehicle/mavlink/remote-log/session'

import { useMainVehicleStore } from './mainVehicle'

const idleStats: RemoteLogSessionStats = {
  state: 'idle',
  blocks: 0,
  bytes: 0,
  duplicates: 0,
  missing: 0,
  givenUp: 0,
  bytesPerSecond: 0,
}

export const useDataflashLogsStore = defineStore('dataflash-logs', () => {
  const vehicleStore = useMainVehicleStore()

  // Machine-local: every computer capturing would acknowledge as the same ground station and keep its own copy
  const captureEnabled = useStorage('cockpit-capture-mavlink-dataflash-logs', false)
  const stats = shallowRef<RemoteLogSessionStats>(idleStats)
  const savedLogs = ref<string[]>([])
  const capturedByOtherWindow = ref(false)

  // mavlink2rest drops every block, since its dialect types the block number as an enum, so over its websocket a
  // START would only make the vehicle stream a log nobody can receive. Lift this once mavlink2rest carries them.
  const isDirectLink = (): boolean => ConnectionManager.mainConnection()?.uri().type() !== Connection.Type.WebSocket
  const linkCanDeliverBlocks = ref(isDirectLink())
  ConnectionManager.onMainConnection.add(() => {
    linkCanDeliverBlocks.value = isDirectLink()
  })

  const refreshSavedLogs = async (): Promise<void> => {
    try {
      savedLogs.value = await listDataflashLogs()
    } catch (error) {
      console.warn('Could not list the dataflash logs.', error)
    }
  }

  let recording: DataflashLogRecording | undefined
  let saving = Promise.resolve()

  const saveRecording = async (finished: DataflashLogRecording): Promise<void> => {
    try {
      await finished.finish()
    } catch (error) {
      const reason = messageFromError(error)
      openSnackbar({ message: t`Could not save the vehicle dataflash log. ${reason}`, variant: 'error' })
    }
    await refreshSavedLogs()
  }

  const session = new RemoteLogSession({
    ownSystemId: GCS_SYSTEM_ID,
    ownComponentId: GCS_COMPONENT_ID,
    getVehicleSystemId: () => (vehicleStore.isVehicleOnline ? vehicleStore.mainVehicle?.systemId : undefined),
    canRequestStream: () => linkCanDeliverBlocks.value,
    send: (targetSystem, targetComponent, seqno, ack) => {
      const status = ack
        ? MavRemoteLogDataBlockStatuses.MAV_REMOTE_LOG_DATA_BLOCK_ACK
        : MavRemoteLogDataBlockStatuses.MAV_REMOTE_LOG_DATA_BLOCK_NACK
      // Not Message.RemoteLogBlockStatus, whose hand-written status is a number where mavlink2rest takes an enum
      const message: MavMessage = {
        type: MAVLinkType.REMOTE_LOG_BLOCK_STATUS,
        target_system: targetSystem,
        target_component: targetComponent,
        seqno,
        status: { type: status },
      }
      sendMavlinkMessage(message)
    },
    onLogStarted: () => {
      recording = startDataflashLogRecording(new Date())
    },
    onChunk: (bytes) => recording?.append(bytes),
    onLogFinished: () => {
      const finished = recording
      recording = undefined
      if (finished) saving = saving.then(() => saveRecording(finished))
    },
    onStats: (value) => {
      stats.value = value
    },
  })
  remoteLogDataBlocks.add((block) => session.handleBlock(block))

  const recoverLogs = async (): Promise<void> => {
    try {
      const count = await recoverInterruptedDataflashLogs()
      if (count > 0) {
        const message = ngettext(
          msgid`Recovered ${count} vehicle dataflash log interrupted by Cockpit closing.`,
          `Recovered ${count} vehicle dataflash logs interrupted by Cockpit closing.`,
          count
        )
        openSnackbar({ message, variant: 'info', duration: 5000 })
      }
    } catch (error) {
      console.warn('Could not recover the interrupted dataflash logs.', error)
    }
    await refreshSavedLogs()
  }

  let releaseLock: (() => void) | undefined

  const syncCapture = async (): Promise<void> => {
    if (!captureEnabled.value) {
      if (!releaseLock) return
      session.disable()
      await saving
      releaseLock()
      releaseLock = undefined
      return
    }
    if (!releaseLock) {
      releaseLock = await acquireDataflashCaptureLock()
      capturedByOtherWindow.value = releaseLock === undefined
      if (!releaseLock) return
      // Leftovers are only recovered under the lock, so another window's capture in progress is never taken
      await recoverLogs()
    }
    session.enable()
  }

  const recoverWithCaptureOff = async (): Promise<void> => {
    const release = await acquireDataflashCaptureLock()
    if (!release) return
    await recoverLogs()
    release()
  }

  void refreshSavedLogs()
  let syncing = captureEnabled.value ? Promise.resolve() : recoverWithCaptureOff()
  watch(
    captureEnabled,
    () => {
      syncing = syncing.then(syncCapture)
    },
    { immediate: true }
  )

  return { captureEnabled, stats, savedLogs, capturedByOtherWindow, linkCanDeliverBlocks, refreshSavedLogs }
})
