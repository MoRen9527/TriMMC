// ── TriMMC Tool Permission System (thin shell · C4 batch 2a) ──
// CTO ruling form B (2026-11-21): value surface (TIER_DESCRIPTIONS / backward-compatible
// helpers) + agent-core re-export layer moved into
// @tricompany/orchestration-kit/permissions (single source of truth; fork-debt cure —
// TriMMC vs TriRMC permissions.ts had diverged 138 lines). This file remains a
// forwarding shell so every existing `../agent-loop/permissions.js` import keeps working.
export * from '@tricompany/orchestration-kit/permissions';
