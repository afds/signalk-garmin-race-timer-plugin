# signalk-garmin-race-timer-plugin

[![npm version](https://img.shields.io/npm/v/signalk-garmin-race-timer-plugin.svg)](https://www.npmjs.com/package/signalk-garmin-race-timer-plugin)
[![npm downloads](https://img.shields.io/npm/dm/signalk-garmin-race-timer-plugin.svg)](https://www.npmjs.com/package/signalk-garmin-race-timer-plugin)

Signal K server plugin that decodes Garmin Race Timer broadcasts from NMEA 2000 (PGN 126720, manufacturer code 229) and publishes them as Signal K racing data.

> **Note:** This plugin is read-only. It decodes race timer data broadcast by a physical Garmin race timer device over NMEA 2000. The device operator must start and control the race countdown on the hardware — this plugin cannot initiate or modify the timer.

## Installation

Install **Garmin Race Timer** (`signalk-garmin-race-timer-plugin`) from the Signal K server's Appstore, then enable it under Server → Plugin Config. There are no settings: the values appear as soon as the timer device broadcasts on an NMEA 2000 connection of the server.

## Signal K Paths

| Path | Type | Units | Description |
|---|---|---|---|
| `navigation.racing.timeToStart` | number | s | Countdown time remaining. `0` after race start. |
| `navigation.racing.elapsedTime` | number \| `null` | s | Elapsed race time since start. `null` during countdown. |
| `navigation.racing.startTime` | string \| `null` | ISO 8601 | Predicted start time during countdown, locked to actual time after start. While the countdown is paused it is the start time if resumed now, so it keeps moving. `null` after a countdown reset, or if the race had already been stopped when the plugin first saw it. |
| `navigation.racing.finishTime` | string \| `null` | ISO 8601 | Captured when timer is stopped during race. `null` until then, and again if the race resumes or a new countdown starts. |
| `navigation.racing.status` | string | - | `countdown`, `racing`, `countdownPaused`, `raceFinished` |

The paths are updated with each broadcast (1 Hz). If the broadcasts stop, for example because the device is switched off, the last values remain; check their timestamps, or `lastUpdate` in the [REST API](#rest-api), to detect this.

## Using with signalk-racer

[signalk-racer](https://github.com/gregw/signalk-racer) (2.1.0 or later) works out start line data such as the distance to the line, time to line and time to burn. It has a start timer of its own, but can follow the Garmin timer published by this plugin instead, so the start is run from the Garmin device.

Install and enable both plugins. No further setup is needed: racer's `timerSource` setting defaults to `auto`.

| `timerSource` | Behaviour |
|---|---|
| `auto` (default) | Follows this plugin while it publishes. After 5 seconds of silence racer's own timer takes over, continuing the countdown. |
| `external` | Always follows this plugin; racer's own timer never takes over. |
| `racer` | Ignores this plugin. Both plugins then publish `timeToStart` and `startTime`, so avoid this while the Garmin timer is in use. |

While racer follows the Garmin timer, its own timer controls are refused and `navigation.racing.timerSource` names the source in use. Versions of racer before 2.1.0 do not follow other timers, and publish to the same paths. See racer's [Configuration](https://github.com/gregw/signalk-racer/wiki/Configuration#an-external-start-timer) for details.

## Notifications

Notifications have state `alert` and method `visual` (no sound). They are also cleared when the plugin is stopped.

| Path | Trigger | Cleared when |
|---|---|---|
| `notifications.navigation.racing.raceStart` | Countdown-to-race transition (race begins) | Race finishes or new countdown starts |
| `notifications.navigation.racing.raceFinish` | Race-to-finished transition (timer stopped during race). Includes elapsed time in message. | Race resumes or new countdown starts |

## NMEA 2000 Data

The plugin registers a custom canboatjs definition for **PGN 126720** (Garmin proprietary, manufacturer code 229). It listens for 39-byte "data exchange" messages (command byte `0xFE`) with message type `0x0002` (timer data), broadcast at 1 Hz by the race timer device.

Relevant fields extracted from each message:

| Field | Bits | Description |
|---|---|---|
| Command | 8 | `0xFE` — data exchange (filtered; heartbeat `0xE7` and others are ignored) |
| Message Type | 16 | `0x0002` — timer data (filtered; keepalive `0x0007` and others are ignored) |
| Timer Data Type | 8 | `0x05` — time data |
| Timer Value | 32 | Milliseconds — countdown remaining or elapsed race time, depending on status |
| Timer Status | 8 | `0` = race running, `1` = countdown running, `2` = race paused (finished), `3` = countdown paused |

The full field layout is defined in [`src/pgns.js`](src/pgns.js).

## REST API

`GET /plugins/signalk-garmin-race-timer/state` returns the current timer state as JSON. All fields are `null` until the first timer message is received.

```json
{
  "timeToStart": 0,
  "elapsedTime": 60,
  "startTime": "2025-05-01T09:05:00.000Z",
  "finishTime": null,
  "status": "racing",
  "lastUpdate": "2025-05-01T09:06:00.000Z"
}
```

## Development

```bash
npm run build    # compile TypeScript
npm run watch    # compile on change
npm test         # compile and run tests
```

## Disclaimer

This project is not affiliated with, endorsed by, or associated with Garmin or its subsidiaries. "Garmin" is a registered trademark of Garmin. This plugin is an independent, unofficial project provided for demonstration purposes only. Use at your own risk.

## License

Apache-2.0
