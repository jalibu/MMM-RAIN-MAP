import * as L from 'leaflet'
import * as Log from 'logger'
import {
  changeSubstituteModuleVisibility,
  getIconColor,
  rainConditions,
  RainFrame,
  sanitizeAndFilterFrames
} from './Utils'
import { calculateRetryDelay } from './Retry'
import { Config } from '../types/Config'
import { WeatherPayload, CurrentWeatherPayload, OpenWeatherPayload } from '../types/MagicMirror'

// Global or injected variable declarations

const radarProviders = {
  rainviewer: {
    apiUrl: 'https://api.rainviewer.com/public/weather-maps.json',
    tileUrl: 'https://tilecache.rainviewer.com',
    maxZoom: 7
  },
  librewxr: {
    apiUrl: 'https://api.librewxr.net/public/weather-maps.json',
    tileUrl: 'https://api.librewxr.net',
    maxZoom: Infinity
  }
} as const

interface RuntimeData {
  animationPosition: number
  animationTimer: ReturnType<typeof setTimeout> | null
  updateTimer: ReturnType<typeof setTimeout> | null
  updateCycleId: number
  abortController: AbortController | null
  map: L.Map | null
  mapPosition: number
  numHistoryFrames: number
  numForecastFrames: number
  loopNumber: number
  radarLayers: Map<number, L.TileLayer> | null
  timeDiv: HTMLSpanElement | null
  sliderDiv?: HTMLSpanElement
  timelineDiv?: HTMLSpanElement
  timeframes: RainFrame[]
  percentPerFrame: number
  retryCount: number
  nextRetryDelay: number
  isHiddenDueToNoRain: boolean
}

interface RainMapModule {
  runtimeData: RuntimeData
}

function getRadarProvider(config: Config) {
  const provider = config.provider || 'rainviewer'
  const defaults = radarProviders[provider] || radarProviders.rainviewer
  const baseUrl = config.providerUrl?.replace(/\/$/, '')

  if (provider === 'librewxr' && baseUrl) {
    return {
      ...defaults,
      apiUrl: `${baseUrl}/public/weather-maps.json`,
      tileUrl: baseUrl
    }
  }

  return defaults
}

Module.register<Config, RainMapModule>('MMM-RAIN-MAP', {
  defaults: {
    provider: 'rainviewer',
    animationSpeedMs: 800,
    colorizeTime: true,
    colorScheme: 2,
    defaultZoomLevel: 6,
    displayClockSymbol: true,
    displayTime: true,
    displayTimeline: true,
    displayHoursBeforeRain: -1,
    invertColors: false,
    substituteModules: [],
    substitudeModules: [], // Deprecated - will be removed in future versions, use substituteModules instead.
    extraDelayLastFrameMs: 2000,
    extraDelayCurrentFrameMs: 5000,
    markers: [
      { lat: 49.41, lng: 8.717, color: 'red' },
      { lat: 48.856, lng: 2.35, color: 'green' }
    ],
    mapPositions: [
      { lat: 49.41, lng: 8.717, zoom: 7, loops: 1 },
      { lat: 49.41, lng: 8.717, zoom: 5, loops: 2 },
      { lat: 48.856, lng: 2.35, zoom: 5, loops: 1 },
      { lat: 48.856, lng: 2.35, zoom: 7, loops: 2 },
      { lat: 49.15, lng: 6.154, zoom: 4, loops: 2 }
    ],

    mapUrl: 'https://a.tile.openstreetmap.de/{z}/{x}/{y}.png',
    mapHeight: '420px',
    mapWidth: '420px',
    maxHistoryFrames: 6,
    maxForecastFrames: 0, // Forecast currently unavailable in RainViewer free API
    radarOpacity: 1,
    timeFormat: config.timeFormat || 24,
    timezone: null,
    updateIntervalInSeconds: 600
  },

  /**
   * Runtime state for the rain map animation.
   * @property {number} animationPosition - Current frame index in animation
   * @property {number|null} animationTimer - setTimeout ID for animation loop
   * @property {number|null} updateTimer - setTimeout ID for the next data update
   * @property {number} updateCycleId - Identifies the active update loop
   * @property {AbortController|null} abortController - Controller to cancel pending fetches
   * @property {L.Map|null} map - Leaflet map instance
   * @property {number} mapPosition - Current index in mapPositions array
   * @property {number} numHistoryFrames - Number of past radar frames
   * @property {number} numForecastFrames - Number of future radar frames
   * @property {number} loopNumber - Current loop count for position cycling
   * @property {Map<number, L.TileLayer>|null} radarLayers - Radar tile layers keyed by timestamp
   * @property {HTMLSpanElement|null} timeDiv - Time display element
   * @property {HTMLSpanElement} [sliderDiv] - Timeline slider element
   * @property {HTMLSpanElement} [timelineDiv] - Timeline background element
   * @property {Array<{time: number, path: string}>} timeframes - Radar frame data from API
   * @property {number} [percentPerFrame] - Timeline percentage per frame
   * @property {number} retryCount - Number of consecutive failed API requests
   * @property {number} nextRetryDelay - Delay in ms before next retry attempt
   * @property {boolean} isHiddenDueToNoRain - Tracks if module is hidden because no rain is expected
   */
  runtimeData: {
    animationPosition: 0,
    animationTimer: null,
    updateTimer: null,
    updateCycleId: 0,
    abortController: null,
    map: null,
    mapPosition: 0,
    numHistoryFrames: 0,
    numForecastFrames: 0,
    loopNumber: 1,
    radarLayers: null,
    timeDiv: null,
    timeframes: [],
    percentPerFrame: 0,
    retryCount: 0,
    nextRetryDelay: 0,
    isHiddenDueToNoRain: false
  },

  getStyles() {
    return ['font-awesome.css', 'leaflet.css', 'MMM-RAIN-MAP.css']
  },

  getDom() {
    // Create app-wrapper
    const app = document.createElement('div')
    app.classList.add('rain-map-wrapper')
    if (this.config.invertColors) {
      app.classList.add('inverted-colors')
    }

    // Create time-wrapper
    if (this.config.displayTime) {
      const timeWrapperDiv = document.createElement('div')
      timeWrapperDiv.classList.add('rain-map-time-wrapper')
      timeWrapperDiv.innerHTML = `${this.config.displayClockSymbol ? "<i class='fas fa-clock'></i>" : ''}`
      this.runtimeData.timeDiv = document.createElement('span')
      this.runtimeData.timeDiv.classList.add('rain-map-time')
      timeWrapperDiv.appendChild(this.runtimeData.timeDiv)

      if (this.config.displayTimeline) {
        const timelineWrapper = document.createElement('span')
        timelineWrapper.classList.add('rain-map-timeline-wrapper')

        this.runtimeData.sliderDiv = document.createElement('span')
        this.runtimeData.sliderDiv.classList.add('rain-map-timeslider')
        timelineWrapper.appendChild(this.runtimeData.sliderDiv)
        this.runtimeData.timelineDiv = document.createElement('span')
        this.runtimeData.timelineDiv.classList.add('rain-map-timeline')
        timelineWrapper.appendChild(this.runtimeData.timelineDiv)

        timeWrapperDiv.appendChild(timelineWrapper)
      }

      app.appendChild(timeWrapperDiv)
    }

    // Create map
    const mapDiv = document.createElement('div')
    mapDiv.style.height = this.config.mapHeight
    mapDiv.style.width = this.config.mapWidth
    app.appendChild(mapDiv)

    // Temporary add app-wrapper to body, otherwise leaflet won't initialize correctly
    document.body.appendChild(app)

    const firstPosition = this.config.mapPositions[0]

    this.runtimeData.map = new L.Map(mapDiv, {
      zoomControl: false,
      trackResize: false,
      attributionControl: false
    }).setView([firstPosition.lat, firstPosition.lng], firstPosition.zoom)

    // Sanitize map URL
    new L.TileLayer(this.config.mapUrl.split('$').join('')).addTo(this.runtimeData.map)

    for (const marker of this.config.markers) {
      new L.Marker([marker.lat, marker.lng], {
        icon: new L.Icon({
          iconUrl: this.file(`img/marker-icon-2x-${getIconColor(marker)}.png`),
          shadowUrl: this.file(`img/marker-shadow.png`),
          iconSize: [25, 41],
          iconAnchor: [12, 41],
          shadowSize: [41, 41],
          shadowAnchor: [12, 41]
        })
      }).addTo(this.runtimeData.map)
    }

    // Once the map is initialized, we can remove the app-wrapper from the body and return it to the getDom() function
    document.body.removeChild(app)

    return app
  },

  start() {
    this.runtimeData.radarLayers = new Map()

    if ((this.config.substitudeModules?.length || 0) > 0 && (this.config.substituteModules?.length || 0) === 0) {
      Log.warn('MMM-RAIN-MAP: config key "substitudeModules" is deprecated. Please use "substituteModules" instead.')
    }
    if ((this.config.substitudeModules?.length || 0) > 0 && (this.config.substituteModules?.length || 0) > 0) {
      Log.warn(
        'MMM-RAIN-MAP: Both "substituteModules" and deprecated "substitudeModules" are set. Using "substituteModules".'
      )
    }

    const radarProvider = getRadarProvider(this.config)
    const configuredColorScheme = this.config.colorScheme
    if (radarProvider === radarProviders.rainviewer && configuredColorScheme !== 2) {
      Log.warn(
        `MMM-RAIN-MAP: colorScheme ${configuredColorScheme} is ignored for RainViewer free API. Using colorScheme 2 (Universal Blue).`
      )
      this.config.colorScheme = 2
    }

    if (!Number.isFinite(this.config.radarOpacity)) {
      Log.warn('MMM-RAIN-MAP: radarOpacity must be a number between 0 and 1. Using the default value 1.')
      this.config.radarOpacity = 1
    } else if (this.config.radarOpacity < 0 || this.config.radarOpacity > 1) {
      Log.warn(`MMM-RAIN-MAP: radarOpacity ${this.config.radarOpacity} is outside the range 0-1. Clamping it.`)
      this.config.radarOpacity = Math.min(1, Math.max(0, this.config.radarOpacity))
    }

    // Warn about forecast unavailability once at startup
    if (radarProvider === radarProviders.rainviewer && this.config.maxForecastFrames > 0) {
      Log.warn(
        'MMM-RAIN-MAP: Forecast frames are currently unavailable. ' +
          "RainViewer's free API no longer provides forecast/nowcast data. " +
          'Set maxForecastFrames to 0 to suppress this warning.'
      )
    }

    const maxZoom = radarProvider.maxZoom
    if (maxZoom !== Infinity && this.config.defaultZoomLevel > maxZoom) {
      Log.warn(
        `MMM-RAIN-MAP: defaultZoomLevel ${this.config.defaultZoomLevel} exceeds the maximum zoom level supported by the RainViewer radar tile API (${maxZoom}). Clamping to ${maxZoom}.`
      )
      this.config.defaultZoomLevel = maxZoom
    }
    for (const position of this.config.mapPositions) {
      if (maxZoom !== Infinity && position.zoom !== undefined && position.zoom > maxZoom) {
        Log.warn(
          `MMM-RAIN-MAP: zoom ${position.zoom} in mapPositions exceeds the maximum zoom level supported by the RainViewer radar tile API (${maxZoom}). Clamping to ${maxZoom}.`
        )
        position.zoom = maxZoom
      }
    }

    this.startUpdateLoop()
    this.play()
  },

  startUpdateLoop() {
    if (this.runtimeData.updateTimer) {
      clearTimeout(this.runtimeData.updateTimer)
    }
    const updateCycleId = ++this.runtimeData.updateCycleId
    this.runtimeData.updateTimer = null

    void this.loadData().finally(() => {
      // Skip if suspend()/resume() started a newer cycle while this fetch was in flight
      if (this.runtimeData.updateCycleId !== updateCycleId) {
        return
      }
      const updateDelay = this.runtimeData.nextRetryDelay || this.config.updateIntervalInSeconds * 1000
      this.runtimeData.updateTimer = setTimeout(() => {
        this.startUpdateLoop()
      }, updateDelay)
    })
  },

  play() {
    // Clear any existing timer to prevent multiple timers running in parallel
    // (can happen when module is shown/hidden by carousel)
    if (this.runtimeData.animationTimer) {
      clearTimeout(this.runtimeData.animationTimer)
    }

    let extraDelay = 0
    if (this.runtimeData.animationPosition === this.runtimeData.timeframes.length - 1) {
      extraDelay = this.config.extraDelayLastFrameMs
    } else if (this.runtimeData.animationPosition === this.runtimeData.numHistoryFrames - 1) {
      extraDelay = this.config.extraDelayCurrentFrameMs
    }

    this.runtimeData.animationTimer = setTimeout(() => {
      this.tick()
      this.play()
    }, this.config.animationSpeedMs + extraDelay)
  },

  tick() {
    const { map, radarLayers, timeDiv } = this.runtimeData
    if (!map || !radarLayers || this.runtimeData.timeframes.length === 0) {
      return
    }

    const nextAnimationPosition =
      this.runtimeData.animationPosition < this.runtimeData.timeframes.length - 1
        ? this.runtimeData.animationPosition + 1
        : 0

    // Manage map positions
    if (nextAnimationPosition === 0 && this.config.mapPositions.length > 1) {
      const currentMapPosition = this.config.mapPositions[this.runtimeData.mapPosition]

      if (this.runtimeData.loopNumber === (currentMapPosition.loops || 1)) {
        this.runtimeData.loopNumber = 1
        const nextMapPosition =
          this.runtimeData.mapPosition === this.config.mapPositions.length - 1 ? 0 : this.runtimeData.mapPosition + 1
        this.runtimeData.mapPosition = nextMapPosition
        const nextPosition = this.config.mapPositions[nextMapPosition]
        map.setView(
          new L.LatLng(nextPosition.lat, nextPosition.lng),
          nextPosition.zoom || this.config.defaultZoomLevel,
          {
            animate: false
          }
        )
      } else {
        this.runtimeData.loopNumber += 1
      }
    }

    // Manage radar layers
    const currentTimeframe = this.runtimeData.timeframes[this.runtimeData.animationPosition]
    const currentRadarLayer = radarLayers.get(currentTimeframe.time)

    const nextTimeframe = this.runtimeData.timeframes[nextAnimationPosition]
    const nextRadarLayer = radarLayers.get(nextTimeframe.time)

    if (nextRadarLayer) {
      nextRadarLayer.setOpacity(this.config.radarOpacity)
    }
    if (currentRadarLayer) {
      currentRadarLayer.setOpacity(0.001)
    }

    // Manage time
    if (this.config.displayTime && timeDiv) {
      const date = new Date(nextTimeframe.time * 1000)
      const timeString = date.toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        hour12: this.config.timeFormat !== 24,
        timeZone: this.config.timezone || undefined
      })
      timeDiv.innerHTML = timeString

      if (this.config.colorizeTime) {
        if (nextAnimationPosition < this.runtimeData.numHistoryFrames - 1) {
          timeDiv.classList = 'rain-map-time rain-map-history'
        } else if (nextAnimationPosition === this.runtimeData.numHistoryFrames - 1) {
          timeDiv.classList = 'rain-map-time rain-map-now'
        } else {
          timeDiv.classList = 'rain-map-time rain-map-forecast'
        }
      }

      if (this.config.displayTimeline && this.runtimeData.sliderDiv) {
        this.runtimeData.sliderDiv.style.left = `${this.runtimeData.percentPerFrame * nextAnimationPosition}%`
      }
    }
    this.runtimeData.animationPosition = nextAnimationPosition
  },

  async loadData() {
    // Abort any pending fetch
    this.runtimeData.abortController?.abort()
    this.runtimeData.abortController = new AbortController()

    try {
      const radarProvider = getRadarProvider(this.config)
      const response = await fetch(radarProvider.apiUrl, {
        signal: this.runtimeData.abortController.signal,
        cache: 'no-store'
      })

      if (response.status === 429) {
        this.runtimeData.retryCount++
        this.runtimeData.nextRetryDelay = calculateRetryDelay(
          this.runtimeData.retryCount,
          response.headers.get('Retry-After')
        )
        Log.warn(
          `Rate limited (429). Retry attempt ${this.runtimeData.retryCount} in ${this.runtimeData.nextRetryDelay}ms`
        )
        return
      }

      this.runtimeData.retryCount = 0
      this.runtimeData.nextRetryDelay = 0

      if (!response.ok) {
        Log.error('Error fetching RainViewer timeframes', response.statusText)
        return
      }

      const results = await response.json()

      // Sanitize and filter new frames
      const { historyFrames, forecastFrames } = sanitizeAndFilterFrames(results, this.config)
      this.runtimeData.numHistoryFrames = historyFrames.length
      this.runtimeData.numForecastFrames = forecastFrames.length
      this.runtimeData.timeframes = [...historyFrames, ...forecastFrames]

      const map = this.runtimeData.map
      const radarLayers = this.runtimeData.radarLayers
      if (!map || !radarLayers) {
        return
      }

      // Clear old radar layers using our tracked Map to avoid the Leaflet
      // eachLayer + removeLayer mutation bug (modifying _layers during iteration
      // can silently skip layers, leaving old frames visible at opacity 1).
      for (const layer of radarLayers.values()) {
        map.removeLayer(layer)
      }
      radarLayers.clear()

      this.runtimeData.animationPosition = 0
      if (this.runtimeData.timeframes.length === 0) {
        if (this.runtimeData.timeDiv) {
          this.runtimeData.timeDiv.textContent = ''
        }
        if (this.runtimeData.sliderDiv) {
          this.runtimeData.sliderDiv.style.left = '0%'
        }
        if (this.runtimeData.timelineDiv) {
          this.runtimeData.timelineDiv.style.background = ''
        }
        return
      }

      // Add new radar layers
      for (const timeframe of this.runtimeData.timeframes) {
        const radarLayer = new L.TileLayer(
          `${radarProvider.tileUrl}${timeframe.path}/256/{z}/{x}/{y}/${this.config.colorScheme}/1_1.png`,
          {
            tileSize: 256,
            opacity: timeframe.time === this.runtimeData.timeframes[0].time ? this.config.radarOpacity : 0.001,
            zIndex: 2
          }
        )
        radarLayers.set(timeframe.time, radarLayer)
        if (!map.hasLayer(radarLayer)) {
          map.addLayer(radarLayer)
        }
      }

      // Prepare timeline
      if (this.config.displayTimeline && this.runtimeData.timelineDiv) {
        this.runtimeData.percentPerFrame =
          100 / (this.runtimeData.numHistoryFrames + this.runtimeData.numForecastFrames)
        const historyPart = (this.runtimeData.numHistoryFrames - 1) * this.runtimeData.percentPerFrame
        const forecastPart = this.runtimeData.numForecastFrames * this.runtimeData.percentPerFrame
        this.runtimeData.timelineDiv.style.background = `linear-gradient(to right, var(--color-history) 0% ${historyPart}%, var(--color-now) ${historyPart}% ${
          historyPart + this.runtimeData.percentPerFrame
        }%, var(--color-forecast) ${forecastPart}%)`
      }

      Log.log('Done processing latest RainViewer API request.')
    } catch (err) {
      // Ignore abort errors (expected when suspend() is called)
      if (err instanceof Error && err.name === 'AbortError') {
        return
      }
      this.runtimeData.retryCount = 0
      this.runtimeData.nextRetryDelay = 0
      Log.error('Error fetching RainViewer data', err)
    }
  },

  suspend() {
    // Clear animation timer
    if (this.runtimeData.animationTimer) {
      clearTimeout(this.runtimeData.animationTimer)
      this.runtimeData.animationTimer = null
    }
    // Clear update interval
    this.runtimeData.updateCycleId++
    if (this.runtimeData.updateTimer) {
      clearTimeout(this.runtimeData.updateTimer)
      this.runtimeData.updateTimer = null
    }
    // Abort pending fetch
    this.runtimeData.abortController?.abort()
  },

  resume() {
    // Restart update cycle and animation
    this.startUpdateLoop()
    this.play()
  },

  notificationReceived(
    notificationIdentifier: string,
    payload: WeatherPayload | CurrentWeatherPayload | OpenWeatherPayload
  ) {
    // MagicMirror's core broadcasts notifications without a try/catch, so one bad
    // payload here would otherwise stop delivery to every other module as well.
    try {
      this.dispatchNotification(notificationIdentifier, payload)
    } catch (err) {
      Log.error(`MMM-RAIN-MAP: Failed to handle notification "${notificationIdentifier}"`, err)
    }
  },

  dispatchNotification(
    notificationIdentifier: string,
    payload: WeatherPayload | CurrentWeatherPayload | OpenWeatherPayload
  ) {
    if (this.config.displayHoursBeforeRain < 0) {
      return
    }

    switch (notificationIdentifier) {
      case 'DOM_OBJECTS_CREATED':
        changeSubstituteModuleVisibility(false, this.config)
        break

      case 'CURRENTWEATHER_TYPE':
        if (this.config.displayHoursBeforeRain === 0) {
          const currentCondition = (payload as CurrentWeatherPayload).type
          this.handleCurrentWeatherCondition(currentCondition)
        }
        break

      case 'OPENWEATHER_FORECAST_WEATHER_UPDATE':
      case 'OPENWEATHER_ONE_CALL_FORECAST_WEATHER_UPDATE':
        if (this.config.displayHoursBeforeRain === 0) {
          const currentCondition = (payload as OpenWeatherPayload).current?.weather?.[0]?.icon
          this.handleCurrentWeatherCondition(currentCondition ?? '')
        }
        break

      case 'WEATHER_UPDATED':
        if (this.config.displayHoursBeforeRain > 0) {
          this.handleWeatherUpdate(payload as WeatherPayload)
        }
        break
    }
  },

  handleWeatherUpdate(update: WeatherPayload) {
    const hourlyData = update.hourlyArray
    if (!Array.isArray(hourlyData)) {
      return
    }
    let closestRain = Infinity
    const now = Date.now()
    for (const entry of hourlyData) {
      if (rainConditions.some((condition) => entry.weatherType.includes(condition))) {
        if (entry.date - now < closestRain) {
          closestRain = entry.date - now
        }
      }
    }
    closestRain = closestRain / 1000 / 60 / 60 // convert to hours
    Log.log('Next rain will be in %.1f hours.', closestRain)
    if (closestRain < this.config.displayHoursBeforeRain) {
      this.handleCurrentWeatherCondition('rain')
    } else {
      this.handleCurrentWeatherCondition('')
    }
  },

  handleCurrentWeatherCondition(currentCondition: string) {
    if (currentCondition && rainConditions.some((condition) => currentCondition.includes(condition))) {
      // Rain detected - show module if it was hidden due to no rain
      if (this.runtimeData.isHiddenDueToNoRain) {
        this.runtimeData.isHiddenDueToNoRain = false
        changeSubstituteModuleVisibility(false, this.config)
        this.show(300, undefined, { lockString: this.identifier })
        // Restart animation if not running
        if (!this.runtimeData.animationTimer) {
          this.play()
        }
      }
    } else {
      // No rain - hide module if currently shown
      if (!this.runtimeData.isHiddenDueToNoRain) {
        this.runtimeData.isHiddenDueToNoRain = true
        this.hide(300, undefined, { lockString: this.identifier })
        // Stop animation to save resources
        if (this.runtimeData.animationTimer) {
          clearTimeout(this.runtimeData.animationTimer)
          this.runtimeData.animationTimer = null
        }
        changeSubstituteModuleVisibility(true, this.config)
      }
    }
  }
})
