const pgnDefinitions = require('./pgns')

const PLUGIN_ID = 'signalk-garmin-race-timer'

// Garmin timer status codes
const STATUS_RACE_RUNNING = 0
const STATUS_COUNTDOWN_RUNNING = 1
const STATUS_RACE_PAUSED = 2
const STATUS_COUNTDOWN_PAUSED = 3

const STATUS_NAMES: Record<number, string> = {
  [STATUS_RACE_RUNNING]: 'racing',
  [STATUS_COUNTDOWN_RUNNING]: 'countdown',
  [STATUS_RACE_PAUSED]: 'raceFinished',
  [STATUS_COUNTDOWN_PAUSED]: 'countdownPaused'
}

function isCountdown(status: number): boolean {
  return status === STATUS_COUNTDOWN_RUNNING || status === STATUS_COUNTDOWN_PAUSED
}

export default function (app: any) {
  let lastStatus: number | null = null
  let lockedStartTime: string | null = null
  let lockedFinishTime: string | null = null
  let lastCountdownPausedValueMs: number | null = null
  let countdownReset = false
  let raceStartNotificationActive = false
  let raceFinishNotificationActive = false
  let n2kHandler: ((pgnData: any) => void) | null = null
  let currentState: TimerState = {
    timeToStart: null,
    elapsedTime: null,
    startTime: null,
    finishTime: null,
    status: null,
    lastUpdate: null
  }

  function publishMeta() {
    app.handleMessage(PLUGIN_ID, {
      updates: [{
        meta: [
          {
            path: 'navigation.racing.timeToStart',
            value: {
              description: 'Time left before race start (countdown). 0 after start.',
              units: 's'
            }
          },
          {
            path: 'navigation.racing.elapsedTime',
            value: {
              description: 'Elapsed race time since start',
              units: 's'
            }
          },
          {
            path: 'navigation.racing.startTime',
            value: {
              description: 'Race start time. Predicted during countdown, actual after start. Null when unknown or the countdown is reset.'
            }
          },
          {
            path: 'navigation.racing.finishTime',
            value: {
              description: 'Time when race timer was stopped after start (finish time)'
            }
          },
          {
            path: 'navigation.racing.status',
            value: {
              description: 'Race timer status: countdown, racing, countdownPaused, raceFinished'
            }
          }
        ]
      }]
    })
    app.debug('Published path metadata')
  }

  function handleParsedPgn(pgnData: any) {
    if (pgnData.pgn !== 126720) return

    const f = pgnData.fields
    app.debug('[n2k] PGN 126720 received: %j', f)

    if (!f) {
      app.debug('[n2k] Skipping: no fields')
      return
    }

    // canboat emits field Ids when Signal K parses NMEA 2000 data in camel mode.
    // Fall back to field Names for compatibility with older parser configurations.
    const command = f.command ?? f['Command']
    const messageType = f.messageType ?? f['Message Type']
    const timerDataType = f.timerDataType ?? f['Timer Data Type']
    const timerValueMs: number = f.timerValue ?? f['Timer Value']
    const timerStatus: number = f.timerStatus ?? f['Timer Status']

    // Filter for Garmin timer data messages
    if (command !== 254) {
      app.debug('[n2k] Skipping: Command=%d (want 254)', command)
      return
    }
    if (messageType !== 2) {
      app.debug('[n2k] Skipping: Message Type=%d (want 2)', messageType)
      return
    }
    if (timerDataType !== 5) {
      app.debug('[n2k] Skipping: Timer Data Type=%d (want 5)', timerDataType)
      return
    }

    if (timerValueMs === undefined || timerStatus === undefined) {
      app.debug('[n2k] Skipping: Timer Value or Timer Status missing')
      return
    }

    const statusName = STATUS_NAMES[timerStatus]
    if (!statusName) {
      app.debug('Unknown timer status: %d', timerStatus)
      return
    }

    const timeSeconds = timerValueMs / 1000
    const now = Date.now()
    const values: Array<{ path: string; value: any }> = []

    if (isCountdown(timerStatus)) {
      // Countdown mode: timerValue is time until start — reset previous race state
      lockedStartTime = null
      lockedFinishTime = null
      clearNotification('raceStart')
      clearNotification('raceFinish')

      // Detect countdown reset: time increases while status stays countdownPaused
      // The device repeats its state at 1 Hz, so stay reset until the countdown runs again
      const isReset = timerStatus === STATUS_COUNTDOWN_PAUSED &&
        lastCountdownPausedValueMs !== null &&
        timerValueMs > lastCountdownPausedValueMs
      if (isReset) {
        app.debug('Countdown reset detected: %dms → %dms', lastCountdownPausedValueMs, timerValueMs)
        countdownReset = true
      }

      if (timerStatus === STATUS_COUNTDOWN_PAUSED) {
        lastCountdownPausedValueMs = timerValueMs
      } else {
        lastCountdownPausedValueMs = null
        countdownReset = false
      }

      values.push(
        { path: 'navigation.racing.timeToStart', value: timeSeconds },
        { path: 'navigation.racing.elapsedTime', value: null },
        { path: 'navigation.racing.status', value: statusName },
        {
          path: 'navigation.racing.startTime',
          value: countdownReset ? null : new Date(now + timerValueMs).toISOString()
        },
        { path: 'navigation.racing.finishTime', value: null }
      )
    } else {
      // Race mode: timerValue is elapsed time since start
      lastCountdownPausedValueMs = null
      countdownReset = false

      const justFinished = timerStatus === STATUS_RACE_PAUSED &&
        lastStatus !== null && lastStatus !== STATUS_RACE_PAUSED

      // Detect countdown→race transition (race start)
      if (lastStatus !== null && isCountdown(lastStatus) && timerStatus === STATUS_RACE_RUNNING) {
        lockedStartTime = new Date(now - timerValueMs).toISOString()
        app.debug('Race started at %s', lockedStartTime)
        emitRaceStartNotification()
      }

      // Fallback if we missed the transition. Not possible for a race that was already
      // stopped when first seen: how long ago it was stopped is unknown.
      if (!lockedStartTime && (timerStatus === STATUS_RACE_RUNNING || justFinished)) {
        lockedStartTime = new Date(now - timerValueMs).toISOString()
      }

      // Detect transition to raceFinished, also straight from countdown if the race was
      // started and stopped between two broadcasts
      if (justFinished) {
        lockedFinishTime = new Date(now).toISOString()
        app.debug('Race finished at %s (elapsed %ds)', lockedFinishTime, timeSeconds)
        clearNotification('raceStart')
        emitRaceFinishNotification(timeSeconds)
      }

      // Clear finishTime if race resumes
      if (lastStatus === STATUS_RACE_PAUSED && timerStatus === STATUS_RACE_RUNNING) {
        lockedFinishTime = null
        app.debug('Race resumed, clearing finishTime')
        clearNotification('raceFinish')
      }

      values.push(
        { path: 'navigation.racing.timeToStart', value: 0 },
        { path: 'navigation.racing.elapsedTime', value: timeSeconds },
        { path: 'navigation.racing.status', value: statusName },
        { path: 'navigation.racing.startTime', value: lockedStartTime },
        { path: 'navigation.racing.finishTime', value: lockedFinishTime }
      )
    }

    lastStatus = timerStatus
    currentState = {
      timeToStart: isCountdown(timerStatus) ? timeSeconds : 0,
      elapsedTime: isCountdown(timerStatus) ? null : timeSeconds,
      startTime: values.find(v => v.path === 'navigation.racing.startTime')!.value,
      finishTime: lockedFinishTime,
      status: statusName,
      lastUpdate: new Date(now).toISOString()
    }

    app.debug('Publishing: status=%s timerValue=%dms', statusName, timerValueMs)
    app.handleMessage(PLUGIN_ID, { updates: [{ values }] })
  }

  function clearNotification(name: 'raceStart' | 'raceFinish') {
    const flag = name === 'raceStart' ? raceStartNotificationActive : raceFinishNotificationActive
    if (!flag) return
    app.handleMessage(PLUGIN_ID, {
      updates: [{
        values: [{
          path: `notifications.navigation.racing.${name}`,
          value: { state: 'normal', method: [], message: '' }
        }]
      }]
    })
    if (name === 'raceStart') raceStartNotificationActive = false
    else raceFinishNotificationActive = false
  }

  function emitRaceStartNotification() {
    app.handleMessage(PLUGIN_ID, {
      updates: [{
        values: [{
          path: 'notifications.navigation.racing.raceStart',
          value: {
            state: 'alert',
            method: ['visual'],
            message: 'Race started!',
            timestamp: new Date().toISOString()
          }
        }]
      }]
    })
    raceStartNotificationActive = true
  }

  function emitRaceFinishNotification(elapsedSeconds: number) {
    const mins = Math.floor(elapsedSeconds / 60)
    const secs = Math.floor(elapsedSeconds % 60)
    app.handleMessage(PLUGIN_ID, {
      updates: [{
        values: [{
          path: 'notifications.navigation.racing.raceFinish',
          value: {
            state: 'alert',
            method: ['visual'],
            message: `Race finished! Elapsed time: ${mins}:${secs.toString().padStart(2, '0')}`,
            timestamp: new Date().toISOString()
          }
        }]
      }]
    })
    raceFinishNotificationActive = true
  }

  const plugin: Plugin = {
    start: function (_props: any) {
      lastStatus = null
      lockedStartTime = null
      lockedFinishTime = null
      lastCountdownPausedValueMs = null
      countdownReset = false

      app.emitPropertyValue('canboat-custom-pgns', pgnDefinitions)
      app.debug('Registered Garmin Race Timer PGN definition')

      n2kHandler = handleParsedPgn
      app.on('N2KAnalyzerOut', n2kHandler)
      app.debug('Subscribed to N2KAnalyzerOut')

      publishMeta()
      app.debug('Plugin started')
    },

    stop: function () {
      if (n2kHandler) {
        app.off('N2KAnalyzerOut', n2kHandler)
        n2kHandler = null
      }
      // Nothing else would clear these once the plugin is stopped
      clearNotification('raceStart')
      clearNotification('raceFinish')
      lastStatus = null
      lockedStartTime = null
      lockedFinishTime = null
      lastCountdownPausedValueMs = null
      countdownReset = false
      currentState = {
        timeToStart: null,
        elapsedTime: null,
        startTime: null,
        finishTime: null,
        status: null,
        lastUpdate: null
      }
      app.debug('Plugin stopped')
    },

    registerWithRouter: function (router: any) {
      router.get('/state', (_req: any, res: any) => {
        res.json(currentState)
      })
    },

    id: PLUGIN_ID,
    name: 'Garmin Race Timer',
    description:
      'Converts Garmin Race Timer NMEA 2000 data to Signal K racing paths',
    schema: {
      type: 'object',
      properties: {}
    }
  }

  return plugin
}

interface TimerState {
  timeToStart: number | null
  elapsedTime: number | null
  startTime: string | null
  finishTime: string | null
  status: string | null
  lastUpdate: string | null
}

interface Plugin {
  start: (props: any) => void
  stop: () => void
  registerWithRouter: (router: any) => void
  id: string
  name: string
  description: string
  schema: any
}
