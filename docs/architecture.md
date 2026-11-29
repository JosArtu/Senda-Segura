# Architecture and decisions

[README](../README.md) · [Source-based project context](project-context.md)

## Current implementation

The interface uses regular product wording without prototype/demo banners. All services remain disconnected. Creating an SOS request records it in memory with a pending status; retry reports that the sending service is unavailable and never produces a receipt. Technical limitations are documented here rather than shown as demo labels throughout the app.

This assignment implements the mobile navigation and screen skeleton. All profile, permission, map-download, alert, and trail-event state is held in React memory. No storage SDK, HTTP client, authentication provider, GPS, Bluetooth, SMS, map provider, or backend is connected to the app. A separate backend service now exists in `backend/` (see [Backend service](#backend-service)), but the app does not call it yet.

Trail events saved during the session stay on this device and are not transmitted. The offline tab no longer includes an example map package, version, or update check. Download and updates of that package are left for the backend.

```mermaid
flowchart TD
    Entry[expo-router/entry] --> Layout[src/app/_layout.tsx]
    Layout --> Provider[DemoSessionProvider]
    Provider --> Root[RootNavigator: Expo Stack]
    Root --> Welcome[Welcome and setup]
    Root --> Tabs[MainTabs: Expo JS Tabs]
    Root --> SOS[SOS stack]
    Root --> Detail[Trail detail and missing-route screen]
    Tabs --> Screens[Map / Trails / Offline maps / Profile]
    SOS --> Emergency[Category / Confirmation / Result]
    Screens --> Components[Shared UI, profile form, permissions, SVG map]
    Emergency --> Components
    Components --> Theme[Constants and theme]
    Screens --> State[useDemoSession: memory only]
    Emergency --> State
    State --> Types[Domain types]
    Screens --> Fixtures[Illustrative fixtures in data/demo.ts]
```

The files under `src/app/` declare URL routes and layouts. They import screen implementations from `src/screens/`, keeping component/helper files outside the router's directory. Layouts register the navigation components under `src/navigation/`. The root provider survives route changes, but a full reload creates a new session.

## Implemented screens

| Route             | Screen and behavior                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `/`               | Welcome/startup: begin profile setup or explore without a profile.                                            |
| `/setup`          | Profile setup: name/phone validation, simulated permission controls, and skip option.                         |
| `/map`            | Main map tab: illustrated forest map, status indicators, prominent SOS action, and pending demo alerts.       |
| `/trails`         | Routes and safety tab: three illustrative routes and safety recommendations.                                  |
| `/trail/[id]`     | Route detail: example distance/duration/difficulty with a return path and map-preparation action.             |
| `/offline`        | Offline maps tab: describes the package. Download and update are not available in the app.                    |
| `/profile`        | Profile tab: edit the session profile, toggle example permissions, and navigate to safety/maps.               |
| `/sos`            | Select an emergency category; Continue stays disabled until selection.                                        |
| `/sos/confirm`    | Review profile/category, cancel, or create a pending request.                                                 |
| `/sos/result`     | Display a pending request; retry without sending and return to the map.                                       |
| `/eventos`        | Choose a trail-event type. A name and description are required only for “Otro”.                               |
| `/eventos/ubicar` | Place the event by tapping the map or using the current location, then save it on this device.                |
| `/eventos/[id]`   | Event detail for a report saved on this device. An unknown id returns to the map.                             |
| Unmatched route   | Recovery screen for unknown pages; invalid trail, event, and missing-alert states also have recovery actions. |

The map, routes, coordinates, accuracy, and package size are illustrative fixtures. The **SafeReport** login/upload example in the mobile PDF is not the Senda Segura flow and has not been imported into the app.

## Navigation graph

```mermaid
flowchart TD
    Welcome["/ — Welcome"] -->|Start| Setup["/setup — Profile setup"]
    Welcome -->|Explore without profile| Map["/map — Map tab"]
    Setup -->|Save or skip| Map
    Map <--> Trails["/trails — Routes and safety tab"]
    Map <--> Offline["/offline — Offline maps tab"]
    Map <--> Profile["/profile — Profile tab"]
    Trails --> Detail["/trail/:id — Route detail"]
    Detail -->|Back| Trails
    Detail -->|Prepare map| Offline
    Profile --> Offline
    Profile --> Trails
    Map -->|Request help| Category["/sos — Category"]
    Category -->|Select and continue| Confirm["/sos/confirm?category=…"]
    Confirm -->|Create pending request| Result["/sos/result?id=…"]
    Category -->|Cancel| Map
    Confirm -->|Back| Category
    Confirm -->|Cancel| Map
    Result -->|Return| Map
    Map -->|Open pending demo alert| Result
    Map -->|Report an event| Report["/eventos — Type and description"]
    Report -->|Continue| Place["/eventos/ubicar — Place on map"]
    Report -->|Cancel| Map
    Place -->|Save on this device| EventDetail["/eventos/:id — Event detail"]
    Place -->|Cancel| Map
    EventDetail -->|Return| Map
```

Tabs are reserved for frequent destinations. SOS and trail-event screens live above the tabs so the user can focus on each flow. Back returns to the previous screen; cancellation dismisses the flow to the map. Confirmation is replaced by the result to avoid returning directly to a submitted form. A synchronous guard also prevents duplicate records from rapid presses.

Only category IDs, trail IDs, and opaque alert or event IDs appear in route parameters. Names, phone numbers, event descriptions, and other profile values stay in memory. Unknown categories redirect to category selection. A trail-event draft is required before placement. Missing alerts after a reload, unknown trails, and unknown events have recovery screens.

## Architecture decisions

| ID      | Decision                                                                                        | Reason and consequence                                                                                                                                                                                                                                                                  |
| ------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-001 | React Native + Expo SDK 58, TypeScript, and **Expo Router**.                                    | Matches the current class example and gives one app for Android/iOS plus a browser preview. Expo is the toolchain; React Native is the UI platform; Expo Router is the navigation choice. It is not a choice between Expo and React Native as competing navigation libraries.           |
| ADR-002 | File-based routes, a root stack, and four JavaScript tabs.                                      | Files map directly to the logical navigation schema. Stacks support forward/back SOS steps; tabs expose the map, safety content, downloads, and profile. Use Expo Router APIs consistently rather than adding a second navigation container.                                            |
| ADR-003 | Thin route files and separate screens/components/data/hooks/constants/navigation/types folders. | Route discovery cannot mistake helpers for screens. Shared UI stays reusable, fixtures stay replaceable, and navigation policy has a clear home.                                                                                                                                        |
| ADR-004 | One small React context for temporary demo state.                                               | The assignment explicitly permits omitting storage and backends. A context is sufficient for cross-screen edits without introducing a state library or accidentally promising persistence. Restarting loses the profile, alerts, and local trail events.                                |
| ADR-005 | An illustrated SVG map and disconnected transport/permission controls.                          | Demonstrates the conceptual screens without map keys, downloads, radio hardware, or OS permission prompts. The interface uses product copy; fixtures and temporary state remain documented as simulated. Alert status never claims rescue receipt.                                      |
| ADR-006 | Explicit confirmation button in this skeleton.                                                  | The PDFs propose a five-second countdown pending rescue-team validation. This implementation uses a deliberate “Solicitar ayuda” action so reviewers can inspect confirmation and cancel deterministically. A real countdown is deferred with its cancellation/acknowledgment protocol. |
| ADR-007 | No login gate; profile setup is skippable.                                                      | The project mockups favor local startup and emergency access. SafeReport's login/registration example is not the Senda Segura contract. Future identity design must preserve the offline requirements.                                                                                  |
| ADR-008 | Senda Segura branding and Spanish UI.                                                           | Uses the charter/repository name while retaining the language and forest-green/cream/red visual vocabulary of the supplied mockups. “La Primavera SOS” remains a source working title.                                                                                                  |
| ADR-009 | Commit the npm lockfile; ignore dependencies, generated native folders, and build output.       | Makes installs reproducible. Expo generates native projects when needed. If custom native code is later maintained directly, revisit the `/android/` and `/ios/` ignore rules.                                                                                                          |

Routing setup follows [Expo's installation guidance](https://docs.expo.dev/router/installation/), [layout model](https://docs.expo.dev/router/basics/navigation-layouts/), and [navigation APIs](https://docs.expo.dev/router/basics/navigation/). Package versions follow the SDK 58 compatibility map and the local class project; `package-lock.json` records the installed resolution.

## Backend service

`backend/` contains a standalone Node.js 22+/Express 5 service with SQLite (`node:sqlite`). Its API contract, payload formats, and configuration are documented in [backend/README.md](../backend/README.md). The mobile app is still not connected to it, and the beacon firmware, SMS provider, and dashboard UI remain separate deliverables.

```mermaid
flowchart LR
    App[Mobile app — not connected yet] -.->|HTTPS: POST /api/alerts| API[Express API]
    App -.->|Bluetooth| Beacon[ESP32 / LoRa beacon]
    Beacon -->|LoRaWAN| TTN[The Things Network]
    TTN -->|Webhook: /api/ttn/uplink| API
    API -->|Acknowledgment downlink| TTN
    SMSP[SMS provider: TBD] -.->|Webhook: /api/sms/inbound| API
    API --> Incidents[Validate / deduplicate by alert ID / incident states]
    Incidents --> DB[(SQLite)]
    API --> Auth[Staff sessions, roles, audit log]
    Dashboard[Ranger dashboard — UI not built] <-->|REST + SSE stream| API
    API --> Content[Content bundle, trail events, offline map packages]
```

| ID      | Decision                                                                                                                | Reason and consequence                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-010 | Node.js + Express 5 in plain ES modules, extending the existing `backend/` TTN downlink server.                         | Keeps the team's initial server and toolchain. Runs with `npm start` and no build step. `createApp()` takes injected config, database, clock, and `fetch` so tests run the real HTTP stack.                                                                                                                                                                                                                                                               |
| ADR-011 | SQLite through `node:sqlite` with in-code migrations.                                                                   | No native add-ons or external database for the prototype. A single file is easy to back up. Moving to a hosted database needs a migration of the same schema.                                                                                                                                                                                                                                                                                             |
| ADR-012 | The client-generated UUID is the alert's identity across channels; `confirmado` means backend persistence.              | Satisfies C11–C12: retries and LoRa/SMS/Internet copies merge into one incident. Delivery (`confirmado`) and ranger action (`recibida → en_atencion → cerrada`) stay separate. A station receipt without backend storage is not confirmation.                                                                                                                                                                                                             |
| ADR-013 | LoRa uplinks arrive through a TTN webhook. A 40-byte binary payload with an optional HMAC, or an 11-byte short payload. | Fits LoRaWAN better than JSON. Only registered beacons are accepted, frame counters guard against replays, and an acknowledgment downlink is queued for the beacon. At data rates that cannot carry 40/48 bytes (US915 DR0), the beacon sends the 11-byte short format without phone or signature. The backend matches it to the full alert by the first 4 bytes of the UUID. The format, the grid, and hex reference vectors are in `backend/README.md`. |
| ADR-014 | Opaque staff session tokens (hashed at rest), scrypt passwords, `ranger`/`admin` roles, and SSE for live alerts.        | Expiring and revocable sessions (C04) without a third-party identity provider. SSE delivers new alerts without reloading (FR-11) over plain HTTP. Tokens are never placed in URLs.                                                                                                                                                                                                                                                                        |
| ADR-015 | Visitor trail reports wait for ranger moderation. Rescue-team notices publish immediately.                              | Prevents unverified reports from reaching other visitors. The app's local-only behavior is unchanged until it is connected.                                                                                                                                                                                                                                                                                                                               |

Open decisions in the PRD still apply: hosting/TLS, SMS provider, key provisioning for `LORA_PAYLOAD_KEY`, final retention period, staff roles validated by rangers, and map package format/source.

A station receipt, a saved backend record, and a ranger taking action are separate events. The current app only creates pending requests. It cannot produce a confirmed outcome until it uses the backend acknowledgment. The memory-only pending list is likewise not the persistent retry queue required by the full project.

## Extension points

- Replace illustrative map rendering only after selecting the offline map SDK; keep GPS availability and package availability separate.
- Introduce storage and transport adapters behind the session/domain boundaries when their contracts are approved. Do not convert demo success to a real receipt without verified acknowledgment.
- Add actual permission requests and device checks per platform; the current switches never touch native permissions.
- Connect the app to the backend through a persistent queue and transport adapter: generate the alert UUID at confirmation, keep it for every retry, and show `confirmado` only from the backend acknowledgment. The ranger UI remains a separate deliverable that consumes `/api/staff/*`. No server-side code is hidden in the mobile routes.
- Apply the source security checklist and physical-device/field acceptance metrics when real services are introduced.
