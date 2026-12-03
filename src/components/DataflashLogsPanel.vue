<template>
  <ExpansiblePanel :is-expanded="!interfaceStore.isOnPhoneScreen">
    <template #title>{{ t`Vehicle dataflash logs (MAVLink stream)` }}</template>
    <template #info>
      {{
        t`Saves the autopilot's onboard log (.bin) while the vehicle streams it over MAVLink. The vehicle's LOG_BACKEND_TYPE parameter must include MAVLink. Only one Cockpit should capture a vehicle at a time, since every Cockpit answers it as the same ground station.`
      }}
    </template>
    <template #content>
      <div class="flex flex-col w-full px-2 mb-3 gap-2">
        <v-switch
          :model-value="dataflashLogsStore.captureEnabled"
          color="white"
          :label="t`Capture vehicle dataflash logs`"
          hide-details
          @update:model-value="setCaptureEnabled"
        />
        <p class="text-sm text-white/70">
          {{
            t`Requires a direct MAVLink connection (serial, UDP or TCP) in Cockpit Standalone, or the simulator; not available over the BlueOS connection yet.`
          }}
        </p>
        <template v-if="dataflashLogsStore.captureEnabled">
          <p v-if="dataflashLogsStore.capturedByOtherWindow" class="text-sm text-yellow-200">
            {{ t`Another Cockpit window on this computer is already capturing.` }}
          </p>
          <p v-else-if="!dataflashLogsStore.linkCanDeliverBlocks" class="text-sm text-yellow-200">
            {{ t`Waiting for a direct MAVLink connection.` }}
          </p>
          <p v-else class="text-sm tabular-nums">{{ statusText }}</p>
        </template>
        <div v-if="dataflashLogsStore.savedLogs.length === 0" class="text-sm text-white/70">
          {{ t`No dataflash logs saved yet.` }}
        </div>
        <div v-else class="flex flex-col rounded-md bg-[#FFFFFF11] max-h-60 overflow-y-auto">
          <div v-for="fileName in dataflashLogsStore.savedLogs" :key="fileName" class="flex items-center gap-2 pl-3">
            <span class="flex-1 min-w-0 truncate text-sm">{{ fileName }}</span>
            <v-btn icon variant="text" size="small" :aria-label="t`Download`" @click="download(fileName)">
              <v-tooltip open-delay="500" activator="parent" location="bottom">{{ t`Download` }}</v-tooltip>
              <v-icon>mdi-download</v-icon>
            </v-btn>
            <v-btn icon variant="text" size="small" :aria-label="t`Delete`" @click="confirmDelete(fileName)">
              <v-tooltip open-delay="500" activator="parent" location="bottom">{{ t`Delete` }}</v-tooltip>
              <v-icon>mdi-delete</v-icon>
            </v-btn>
          </div>
        </div>
      </div>
    </template>
  </ExpansiblePanel>
</template>

<script setup lang="ts">
import { t } from 'ttag'
import { computed, onMounted } from 'vue'

import ExpansiblePanel from '@/components/ExpansiblePanel.vue'
import { useInteractionDialog } from '@/composables/interactionDialog'
import { openSnackbar } from '@/composables/snackbar'
import { deleteDataflashLog, downloadDataflashLog } from '@/libs/dataflash-log-storage'
import { messageFromError } from '@/libs/utils'
import type { RemoteLogSessionState } from '@/libs/vehicle/mavlink/remote-log/session'
import { useAppInterfaceStore } from '@/stores/appInterface'
import { useDataflashLogsStore } from '@/stores/dataflashLogs'

const interfaceStore = useAppInterfaceStore()
const dataflashLogsStore = useDataflashLogsStore()
const { showDialog, closeDialog } = useInteractionDialog()

const stateLabels: Record<RemoteLogSessionState, string> = {
  idle: t`Off`,
  requesting: t`Waiting for the vehicle`,
  streaming: t`Receiving`,
  stopping: t`Stopping`,
}

const statusText = computed(() => {
  const { state, blocks, bytes, bytesPerSecond, missing, givenUp } = dataflashLogsStore.stats
  const stateLabel = stateLabels[state]
  const kilobytes = (bytes / 1000).toFixed(1)
  const rate = (bytesPerSecond / 1000).toFixed(1)
  return t`${stateLabel} · ${blocks} blocks · ${kilobytes} kB · ${rate} kB/s · ${missing} missing · ${givenUp} lost`
})

const setCaptureEnabled = (enabled: boolean | null): void => {
  logUserAction(`${enabled ? 'Enabled' : 'Disabled'} capturing vehicle dataflash logs`)
  dataflashLogsStore.captureEnabled = !!enabled
}

const download = async (fileName: string): Promise<void> => {
  logUserAction(`Downloaded dataflash log "${fileName}"`)
  try {
    if (!(await downloadDataflashLog(fileName))) {
      openSnackbar({ message: t`Could not find the dataflash log "${fileName}".`, variant: 'error' })
      return
    }
    openSnackbar({ message: t`Downloaded ${fileName}`, variant: 'success', duration: 3000 })
  } catch (error) {
    const reason = messageFromError(error)
    openSnackbar({ message: t`Could not download the dataflash log. ${reason}`, variant: 'error' })
  }
}

const deleteLog = async (fileName: string): Promise<void> => {
  logUserAction(`Deleted dataflash log "${fileName}"`)
  try {
    await deleteDataflashLog(fileName)
    openSnackbar({ message: t`Dataflash log deleted.`, variant: 'success', duration: 3000 })
  } catch (error) {
    const reason = messageFromError(error)
    openSnackbar({ message: t`Could not delete the dataflash log. ${reason}`, variant: 'error' })
  }
  await dataflashLogsStore.refreshSavedLogs()
}

const confirmDelete = (fileName: string): void => {
  logUserAction(`Opened the confirmation to delete dataflash log "${fileName}"`)
  showDialog({
    variant: 'warning',
    message: t`Delete the dataflash log "${fileName}"?`,
    actions: [
      {
        text: t`Cancel`,
        size: 'small',
        action: () => {
          logUserAction(`Cancelled deleting dataflash log "${fileName}"`)
          closeDialog()
        },
      },
      {
        text: t`Delete`,
        size: 'small',
        color: 'error',
        action: () => {
          closeDialog()
          deleteLog(fileName)
        },
      },
    ],
  })
}

onMounted(() => dataflashLogsStore.refreshSavedLogs())
</script>
