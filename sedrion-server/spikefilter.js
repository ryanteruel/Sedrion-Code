// Server-side ToF spike filter.
//  1. Plausibility: a reading below 0 or more than PLAUSIBLE_MARGIN_MM beyond the site's empty
//     distance is physically impossible for that bucket, so it is flagged as suspect.
//  2. Jump limit with confirmation: a reading that differs from the last accepted one by more than
//     JUMP_LIMIT_MM is held as "pending" and flagged as suspect. If the NEXT reading agrees with it
//     (within JUMP_LIMIT_MM) the jump was real: the new reading is accepted and the pending one is
//     confirmed. If the next reading is back near the old value, the pending one stays suspect (a spike).
// Suspect readings are still stored (raw data is kept) but are not used as the "latest" reading for
// the dashboard, fill %, alerts, ntfy or predictions.
const JUMP_LIMIT_MM = 40;
const PLAUSIBLE_MARGIN_MM = 50;
const STALE_MS = 10 * 60 * 1000;   // after 10 min with no accepted reading, accept the next one as-is

function isPlausible(tofMm, emptyMm) {
  const tof = Number(tofMm);
  const empty = Number(emptyMm);
  if (!Number.isFinite(tof) || tof < 0) return false;
  if (!Number.isFinite(empty) || empty <= 0) return true;   // no calibration known: only reject negatives
  return tof <= empty + PLAUSIBLE_MARGIN_MM;
}

function createSpikeFilter() {
  const state = new Map();   // nodeId -> { lastGood, lastGoodAt, pending: { tof, packetId } | null }

  function hasState(nodeId) {
    return state.has(nodeId);
  }

  // seed: last accepted reading from the database ({ tof_mm, time }) so a restart keeps filtering.
  function seed(nodeId, row) {
    if (state.has(nodeId)) return;
    state.set(nodeId, {
      lastGood: row && Number.isFinite(Number(row.tof_mm)) ? Number(row.tof_mm) : null,
      lastGoodAt: row && row.time ? new Date(row.time).getTime() : 0,
      pending: null,
    });
  }

  // Returns { suspect, reason, confirmPacketId }.
  function classify(nodeId, tofMm, emptyMm, packetId, now = Date.now()) {
    const tof = Number(tofMm);
    if (!isPlausible(tof, emptyMm)) {
      return { suspect: true, reason: 'implausible', confirmPacketId: null };
    }
    if (!state.has(nodeId)) state.set(nodeId, { lastGood: null, lastGoodAt: 0, pending: null });
    const st = state.get(nodeId);

    const accept = () => {
      st.lastGood = tof;
      st.lastGoodAt = now;
    };

    if (st.lastGood == null || now - st.lastGoodAt > STALE_MS) {
      accept();
      st.pending = null;
      return { suspect: false, reason: null, confirmPacketId: null };
    }
    if (Math.abs(tof - st.lastGood) <= JUMP_LIMIT_MM) {
      accept();
      st.pending = null;            // a pending spike that was not confirmed stays suspect
      return { suspect: false, reason: null, confirmPacketId: null };
    }
    if (st.pending && Math.abs(tof - st.pending.tof) <= JUMP_LIMIT_MM) {
      const confirmPacketId = st.pending.packetId;
      accept();
      st.pending = null;
      return { suspect: false, reason: 'confirmed-jump', confirmPacketId };
    }
    st.pending = { tof, packetId };
    return { suspect: true, reason: 'jump', confirmPacketId: null };
  }

  return { classify, seed, hasState };
}

module.exports = { createSpikeFilter, isPlausible, JUMP_LIMIT_MM, PLAUSIBLE_MARGIN_MM };
