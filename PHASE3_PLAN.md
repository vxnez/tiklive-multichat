# Phase 3 Implementation Plan

## Overview

Extend Statistics and Points/Ranking to cover all 4 platforms (TikTok, Twitch, Kick, YouTube) and enrich Interactivity tab with guides.

---

## Task 1: PointsStore Multi-platform Extension

### 1.1 Modify `packages/server/src/points/store.ts`

- [ ] Add `platform` field to `Viewer` interface (default: "tiktok" for backward compat)
- [ ] Update `StoredViewer` schema to include optional `platform` field
- [ ] Change viewer key from `userId` to composite `${platform}:${userId}`
- [ ] Update `fromStored` to default missing `platform` to "tiktok"
- [ ] Update `publicView` to include `platform` in returned `ViewerPoints`
- [ ] Update `earn` function to handle platform-specific logic if needed
- [ ] Update all board operations (`record`, `get`, `leaderboard`, `adjust`, `debit`, `reset`) to use composite key
- [ ] Add optional `platform` parameter to public methods (default "tiktok" for backward compat)

### 1.2 Modify `packages/server/src/points/PointsStore.ts`

- [ ] Update service interface to include optional `platform` parameter in all methods
- [ ] Update `ViewerPoints` schema in contracts to include optional `platform` field

### 1.3 Modify `packages/contracts/src/points.ts`

- [ ] Add optional `platform: Platform` field to `ViewerPoints` schema
- [ ] Export `Platform` type for use in points

---

## Task 2: Statistics Multi-platform Tracking

### 2.1 Modify `packages/server/src/multichat/MultichatService.ts`

- [ ] Track statistics per platform in the hub/service
- [ ] Ensure events from Kick and YouTube connectors increment stats
- [ ] Add stats aggregation endpoint or extend existing snapshot

### 2.2 Modify `packages/server/src/multichat/MultichatHub.ts`

- [ ] Ensure platform stats are included in status/snapshot
- [ ] Add counters for each platform

### 2.3 Modify `packages/server/src/http.ts`

- [ ] Ensure stats endpoints return per-platform breakdown

---

## Task 3: UI Updates - Statistics Tab

### 3.1 Modify `examples/overlays/app/multichat.js`

- [ ] Update `renderStats()` to show 4-column breakdown (TikTok, Twitch, Kick, YouTube + Total)
- [ ] Add platform icons using `#icon-*` SVGs in stats table
- [ ] Update `renderCounters()` to include Kick and YouTube
- [ ] Ensure real-time updates work for all platforms

### 3.2 Modify `examples/overlays/multichat.html`

- [ ] Update stats table headers for 4 platforms
- [ ] Add platform icon references

### 3.3 Modify `examples/overlays/app/multichat.css`

- [ ] Add styles for platform icons in stats table
- [ ] Ensure solid brand colors (no gradients)

---

## Task 4: UI Updates - Points/Ranking Tab

### 4.1 Modify `examples/overlays/app/multichat.js`

- [ ] Add platform filter tabs (All, TikTok, Twitch, Kick, YouTube)
- [ ] Update `loadPoints()` to send platform filter to API
- [ ] Update `renderLeaderboard()` to show platform icon per viewer
- [ ] Update points adjustment/reset to include platform
- [ ] Update API calls to include platform parameter

### 4.2 Modify `examples/overlays/multichat.html`

- [ ] Add platform filter tab UI
- [ ] Add platform icon column in leaderboard

### 4.3 Modify `examples/overlays/app/multichat.css`

- [ ] Style platform filter tabs
- [ ] Style platform icons in leaderboard

---

## Task 5: UI Updates - Interactivity Tab Guides

### 5.1 Modify `examples/overlays/multichat.html`

- [ ] Add collapsible guide cards for Polls, Wheel, Shop
- [ ] Include: what it does, supported platforms, 2-3 practical examples

### 5.2 Modify `examples/overlays/app/multichat.css`

- [ ] Style guide cards (solid colors, no gradients)
- [ ] Style collapsible behavior

### 5.3 Modify `examples/overlays/app/multichat.js`

- [ ] Add toggle functionality for guide cards

---

## Task 6: Backend API Updates for Multi-platform Points

### 6.1 Modify `packages/server/src/http.ts`

- [ ] Update points endpoints to accept optional `platform` query param
- [ ] Update leaderboard query to filter by platform
- [ ] Update viewer get/adjust/reset to use composite key
- [ ] Ensure backward compatibility (default platform = "tiktok")

---

## Task 7: Tests

### 7.1 Modify `packages/server/src/points/PointsStore.test.ts`

- [ ] Add tests for multi-platform point accumulation
- [ ] Test backward compatibility (legacy data without platform)
- [ ] Test composite key prevents collisions
- [ ] Test leaderboard filtering by platform

### 7.2 Modify `packages/server/src/multichat/MultichatHttp.test.ts`

- [ ] Add tests for multi-platform stats endpoints
- [ ] Test points API with platform parameter

---

## Task 8: Documentation

### 8.1 Modify `docs/PROTOCOL.md`

- [ ] Document multi-platform stats fields
- [ ] Document points API changes (platform parameter)
- [ ] Document composite key format

---

## Execution Order

1. Contracts (points.ts) - Add platform to ViewerPoints
2. PointsStore (store.ts + PointsStore.ts) - Core multi-platform logic
3. HTTP endpoints - API support for platform filter
4. MultichatService/Hub - Stats tracking per platform
5. UI - Statistics tab
6. UI - Points/Ranking tab
7. UI - Interactivity guides
8. Tests
9. Documentation
10. Validation (typecheck, lint, test, test:node)
