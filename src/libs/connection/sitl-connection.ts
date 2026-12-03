import { v4 as uuid } from 'uuid'

import { appSitlVersion, checkSitlVersion } from '@/libs/sitl-version'
import { isElectron } from '@/libs/utils'

import * as Connection from './connection'
import type { Package } from './m2r/messages/mavlink2rest'
import { MavComponent, MAVLinkType } from './m2r/messages/mavlink2rest-enum'
import type { Message } from './m2r/messages/mavlink2rest-message'
import { RawMavlinkCodec } from './raw-mavlink-codec'

/**
 * Names this page's physics channel between the SITL worker and BlueSim, so other Cockpit tabs do not cross it.
 * One per page load rather than in sessionStorage, which a duplicated tab copies.
 */
export const sitlPhysicsChannelId = uuid()

const RELOAD_KEY = 'cockpit-sitl-isolation-reload'
// Set alongside RELOAD_KEY when the isolation reload is what put the simulator in the address
const ADDED_URI_KEY = 'cockpit-sitl-isolation-reload-added-uri'
// The page opened by the isolation reload starts within milliseconds of the guard being stored, so the window only has
// to cover slow devices. A hard reload can be handed an older copy of the session storage holding the guard, so the
// window must stay shorter than a person can hard reload after the page appears
const ISOLATION_RELOAD_WINDOW_MS = 2000
// Date.now() and performance.timeOrigin are separate clocks that can disagree slightly
const ISOLATION_RELOAD_CLOCK_SKEW_MS = 1000
// The first visit waits for Cockpit's service worker to download the whole app
const SERVICE_WORKER_TIMEOUT_MS = 60_000
// Florianópolis, Brazil, as lat,lng,alt,yaw. Kept equal to the worker's own fallback for pages that do not pass it.
const DEFAULT_HOME = '-27.598524,-48.459752,0,0'
// ArduPilot ignores the origin until its EKF has started, about a second or two after the first heartbeat
const ORIGIN_RETRY_INTERVAL_MS = 1000
const ORIGIN_MAX_ATTEMPTS = 15
const SITL_SYSTEM_ID = 1
const ONLY_ON_PAGES = 'The simulator only runs in the Cockpit web version on GitHub Pages.'
const VERSION_MISMATCH =
  "The simulator files are from different Cockpit versions (an old cached copy). Reload the page; if it persists, clear this site's data."

/**
 * Posted by the SITL worker when the simulator could not load
 */
interface SitlWorkerError {
  /**
   * Tells it apart from the stages and the serial bytes
   */
  type: 'error'
  /**
   * What the simulator failed with
   */
  message: string
  /**
   * Whether it failed because its files are from different builds
   */
  isVersionMismatch: boolean
}

declare const __SITL_AVAILABLE__: boolean

/**
 * Whether the simulator can run here: the build includes it and the page can be cross-origin isolated
 * @returns {boolean}
 */
export const isSitlAvailable = (): boolean =>
  __SITL_AVAILABLE__ && window.isSecureContext && 'serviceWorker' in navigator && !isElectron()

/**
 * How far a sitl:// connection got through starting up
 */
export type SitlStage = 'idle' | 'loading-autopilot' | 'waiting-for-simulator' | 'running' | 'failed'

const sitlStageLogs: Record<SitlStage, string> = {
  'idle': 'stopped',
  'loading-autopilot': 'loading',
  'waiting-for-simulator': 'started, waiting for the simulator physics',
  'running': 'running',
  'failed': 'failed to start',
}
let sitlStage: SitlStage = 'idle'
let sitlStartedAt = 0
const sitlStageListeners = new Set<(stage: SitlStage) => void>()

const setSitlStage = (stage: SitlStage): void => {
  if (stage === sitlStage) return
  sitlStage = stage
  const seconds = ((performance.now() - sitlStartedAt) / 1000).toFixed(1)
  console.info(`ArduPilot SITL ${sitlStageLogs[stage]} (${seconds} s)`)
  sitlStageListeners.forEach((listener) => listener(stage))
}

/**
 * Follow how far the sitl:// connection got through starting up
 * @param {(stage: SitlStage) => void} listener Called with the current stage, then on every change
 * @returns {() => void} Stops following
 */
export const onSitlStageChange = (listener: (stage: SitlStage) => void): (() => void) => {
  sitlStageListeners.add(listener)
  listener(sitlStage)
  return () => {
    sitlStageListeners.delete(listener)
  }
}

/**
 * Where a sitl:// connection starts the vehicle
 */
export interface SitlHome {
  /**
   * Latitude, in degrees
   */
  lat: number
  /**
   * Longitude, in degrees
   */
  lon: number
}

/**
 * Reads the position from a SITL home option
 * @param {string} home The home option, as lat,lon,alt,heading
 * @returns {SitlHome | null} The position, or null when it is not a valid one
 */
export const parseSitlHome = (home: string): SitlHome | null => {
  const [lat, lon] = home.split(',').map((value) => (value.trim() === '' ? NaN : Number(value)))
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null
  return { lat, lon }
}

/**
 * The SET_GPS_GLOBAL_ORIGIN that puts the simulated vehicle's EKF origin at its home. Without an origin, which the
 * first GPS fix only sets several seconds after the link, ArduSub warns "Compass performance degraded" when arming
 * @param {string} home The home option, as lat,lon,alt,heading
 * @returns {Package | null} The mavlink2rest message, or null when the home is not a valid position
 */
export const getSitlOriginMessage = (home: string): Package | null => {
  const position = parseSitlHome(home)
  if (position === null) return null
  const altitude = Number(home.split(',')[2])
  const message: Message.SetGpsGlobalOrigin = {
    type: MAVLinkType.SET_GPS_GLOBAL_ORIGIN,
    target_system: SITL_SYSTEM_ID,
    latitude: Math.round(position.lat * 1e7),
    longitude: Math.round(position.lon * 1e7),
    altitude: Number.isFinite(altitude) ? Math.round(altitude * 1e3) : 0,
    time_usec: 0,
  }
  return {
    header: { system_id: 255, component_id: Number(MavComponent.MAV_COMP_ID_UDP_BRIDGE), sequence: 0 },
    message,
  }
}

let activeSitlConnection: SitlConnection | undefined = undefined
let activeSitlHome: SitlHome | null = null

/**
 * Where the running sitl:// connection started the vehicle, known as soon as that connection starts
 * @returns {SitlHome | null} The home position, or null without a sitl:// connection
 */
export const getSitlHome = (): SitlHome | null => activeSitlHome

/**
 * Whether this page was opened by the isolation reload, rather than holding a stale copy of its guard
 * @param {string | null} stored When the isolation reload happened, as stored in the session storage
 * @param {number} timeOrigin When this page's navigation started
 * @returns {boolean} True if this page already is the result of the one automatic reload
 */
export const isRecentIsolationReload = (stored: string | null, timeOrigin: number): boolean => {
  if (stored === null) return false
  const reloadedAt = Number(stored)
  if (!Number.isFinite(reloadedAt)) return false
  const elapsed = timeOrigin - reloadedAt
  return elapsed >= -ISOLATION_RELOAD_CLOCK_SKEW_MS && elapsed <= ISOLATION_RELOAD_WINDOW_MS
}

// A page restored from the back/forward cache is still the one that was not isolated
const reloadIfRestored = (event: PageTransitionEvent): void => {
  if (event.persisted) window.location.reload()
}

/**
 * ArduPilot SITL compiled to WebAssembly, running in a worker inside Cockpit (public/sitl/worker.js).
 * The URI host is the binary under sitl/ (sitl://ardusub loads sitl/ardusub.js).
 * Optional parameters:
 * - model: SITL physics model, vectored by default, JSON for an external simulator like BlueSim
 * - defaults: parameter file under sitl/ loaded as SITL defaults
 * - home: start location as lat,lon,alt,heading
 * The binaries are only published with the GitHub Pages build.
 * @example sitl://ardusub?model=JSON&defaults=bluesim.parm&home=33.810313,-118.393867,0,270
 */
export class SitlConnection extends Connection.Abstract {
  private _codec = new RawMavlinkCodec()
  private _worker: Worker | undefined
  private _disposed = false
  private _originTimer: ReturnType<typeof setInterval> | undefined
  private _textDecoder = new TextDecoder()

  /**
   * Start the simulator, reloading the page first when it is not cross-origin isolated.
   * Resolves once the simulator sends its first bytes, rejects with a message for the user otherwise.
   */
  async initialize(): Promise<void> {
    if (sessionStorage.getItem(ADDED_URI_KEY) !== null) {
      // The address only carried the simulator for the isolation reload, it must not outlive it,
      // even when isolation failed
      const url = new URL(window.location.href)
      url.searchParams.delete('MAVLink2RestWebsocketURI')
      window.history.replaceState(window.history.state, '', url)
    }
    if (!crossOriginIsolated) {
      await this.reloadWithIsolation()
      return
    }
    sessionStorage.removeItem(RELOAD_KEY)
    sessionStorage.removeItem(ADDED_URI_KEY)
    const home = this.uri().entries().get('home') ?? DEFAULT_HOME
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    activeSitlConnection = this
    activeSitlHome = parseSitlHome(home)
    sitlStartedAt = performance.now()
    setSitlStage('loading-autopilot')

    await this._codec.initialize()
    // The page reloads to the server's build, which has matching simulator files
    if (this._disposed || (await checkSitlVersion()) === 'stale') return

    const options = this.uri().entries()
    const workerUrl = new URL('sitl/worker.js', document.baseURI)
    workerUrl.searchParams.set('binary', this.uri().host)
    workerUrl.searchParams.set('model', options.get('model') ?? 'vectored')
    workerUrl.searchParams.set('v', appSitlVersion.sitl)
    workerUrl.searchParams.set('channel', sitlPhysicsChannelId)
    workerUrl.searchParams.set('home', home)
    const defaults = options.get('defaults')
    if (defaults !== undefined) workerUrl.searchParams.set('defaults', defaults)
    const worker = new Worker(workerUrl, { type: 'module' })
    this._worker = worker
    await new Promise<void>((resolve, reject) => {
      const fail = (reason: string, message: string): void => {
        console.error('Simulator stopped:', reason)
        setSitlStage('failed')
        reject(new Error(message))
      }
      const host = this.uri().host
      const genericFailure = `Could not start the simulator '${host}'. It needs the Cockpit web version on GitHub Pages, if you are already there, reload the page.`
      // The worker posts its stage as a string, the simulator serial output as bytes, and an object if it fails
      worker.onmessage = (event: MessageEvent<Uint8Array | SitlStage | 'stale' | SitlWorkerError>) => {
        const data = event.data
        if (data === 'stale') {
          checkSitlVersion()
          return
        }
        if (typeof data === 'string') {
          setSitlStage(data)
          return
        }
        if (!(data instanceof Uint8Array)) {
          fail(data.message, data.isVersionMismatch ? VERSION_MISMATCH : genericFailure)
          return
        }
        resolve()
        this._codec.decode(data, (message) => {
          // The autopilot only reports its origin once one is set
          if (this._originTimer !== undefined && this._textDecoder.decode(message).includes('"GPS_GLOBAL_ORIGIN"')) {
            this.stopSettingOrigin()
          }
          this.onRead.emit_value(message)
        })
      }
      worker.onerror = (event: Event) => fail((event as ErrorEvent).message, genericFailure)
    })
    if (!this._disposed) this.setOriginToHome(home)
  }

  /**
   * Keep sending the home as the EKF origin until the autopilot confirms it. When the GPS set an origin first, the
   * autopilot answers nothing, so the attempt limit ends it
   * @param {string} home The home option, as lat,lon,alt,heading
   */
  private setOriginToHome(home: string): void {
    const message = getSitlOriginMessage(home)
    if (message === null) return
    const bytes = new TextEncoder().encode(JSON.stringify(message))
    let attempts = 0
    this._originTimer = setInterval(() => {
      this.write(bytes)
      attempts += 1
      if (attempts >= ORIGIN_MAX_ATTEMPTS) this.stopSettingOrigin()
    }, ORIGIN_RETRY_INTERVAL_MS)
  }

  /**
   * Stop sending the EKF origin
   */
  private stopSettingOrigin(): void {
    clearInterval(this._originTimer)
    this._originTimer = undefined
  }

  /**
   * The service worker only isolates navigations that select a SITL, and it may not control
   * the page yet on the first visit, so navigate once more with the SITL in the URL.
   */
  private async reloadWithIsolation(): Promise<void> {
    if (!isSitlAvailable()) {
      throw new Error(ONLY_ON_PAGES)
    }
    const browserMessage = 'This browser could not prepare the page for the simulator. Use Chrome, Edge or Firefox.'
    if (isRecentIsolationReload(sessionStorage.getItem(RELOAD_KEY), performance.timeOrigin)) {
      throw new Error(browserMessage)
    }
    const hadParameter = new URLSearchParams(window.location.search).has('MAVLink2RestWebsocketURI')
    sessionStorage.removeItem(RELOAD_KEY)
    sessionStorage.removeItem(ADDED_URI_KEY)
    // The same function reference is only registered once, however many times this runs
    window.addEventListener('pageshow', reloadIfRestored)
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(browserMessage)), SERVICE_WORKER_TIMEOUT_MS)
    })
    await Promise.race([navigator.serviceWorker.ready, timeout])
    if (this._disposed) return
    const url = new URL(window.location.href)
    url.searchParams.set('MAVLink2RestWebsocketURI', this.uri().toString())
    // replace() to a URL that differs only in its fragment, or not at all, does not reload the page
    window.history.replaceState(window.history.state, '', url)
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()))
    if (!hadParameter) sessionStorage.setItem(ADDED_URI_KEY, 'true')
    window.location.reload()
  }

  /**
   * Stop the simulator, terminating its worker also ends all of its threads
   * @returns {boolean}
   */
  disconnect(): boolean {
    this._disposed = true
    this.stopSettingOrigin()
    // The connection replacing this one starts before this one is disconnected
    if (activeSitlConnection === this) {
      activeSitlConnection = undefined
      activeSitlHome = null
    }
    this._worker?.terminate()
    this._worker = undefined
    setSitlStage('idle')
    return true
  }

  /**
   * The simulator starts in initialize, nothing to do here
   * @returns {boolean}
   */
  connect(): boolean {
    return true
  }

  /**
   * Check if the simulator worker is running
   * @returns {boolean}
   */
  isConnected(): boolean {
    return this._worker !== undefined
  }

  /**
   * Send a mavlink2rest JSON message to the simulator serial port
   * @param  {Uint8Array} data
   * @returns {boolean}
   */
  write(data: Uint8Array): boolean {
    if (this._worker === undefined) {
      return false
    }
    try {
      const message = this._codec.encode(data)
      if (message === undefined) {
        return false
      }
      this._worker.postMessage(message)
      return true
    } catch (error) {
      console.error('Error writing to connection:', error)
      return false
    }
  }
}
