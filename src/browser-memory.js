"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { isAdaptiveActiveCycle, isPanicActive, memoryRecycleThresholdMb } = require("./scheduler");

const MAX_RECYCLE_DEFERRAL_MS = 5 * 60 * 1000;

// Only use a dedicated watcher unit. A container root or login session could
// include unrelated processes. shmem is part of file, not anon, on cgroup v2.
function serviceMemoryMb(read = file => fs.readFileSync(file, "utf8")) {
  try {
    const group = read("/proc/self/cgroup").match(/^0::(\/[^\n]*\/vine-watcher\.service)$/m)?.[1];
    if (!group || group.split("/").includes("..")) return null;
    const stat = read(path.join("/sys/fs/cgroup", group, "memory.stat"));
    const anon = Number(stat.match(/^anon (\d+)$/m)?.[1]);
    const shared = Number(stat.match(/^shmem (\d+)$/m)?.[1]);
    if (anon > 0 && Number.isFinite(shared)) return Math.ceil((anon + shared) / 1048576);
  } catch {
    // Outside Linux or with restricted /proc, keep the existing RSS guard.
  }
  return null;
}

function memorySample(config, previous, rssMb, serviceMb = serviceMemoryMb()) {
  const source = serviceMb === null ? "rss" : "cgroup";
  const usedMb = serviceMb ?? rssMb;
  const baselineMb = previous?.source === source ? Math.min(previous.baselineMb, usedMb) : usedMb;
  const effectiveThresholdMb = memoryRecycleThresholdMb(config, baselineMb);
  // RSS counts shared pages repeatedly. Never apply the absolute cgroup
  // emergency threshold to that larger number if memory.stat disappears.
  const emergencyMb = Math.ceil(1.5 * (serviceMb === null ? effectiveThresholdMb : config.browserMemoryRecycleMb));
  const highSamples = usedMb >= effectiveThresholdMb
    ? (previous?.source === source ? previous.highSamples : 0) + 1 : 0;
  return {
    source, usedMb, baselineMb, effectiveThresholdMb, emergencyMb, highSamples,
    processTreeRssMb: rssMb, thresholdMb: config.browserMemoryRecycleMb,
    cooldownMinutes: Math.round(config.browserMemoryRecycleCooldownMs / 60000)
  };
}

function recyclePlan(config, { sample, adaptiveState, browserStartedAt, lastMemoryRecycleAt,
  deferredSince, now, monotonicMs }) {
  const age = now - browserStartedAt;
  const scheduled = config.browserRestartIntervalMs > 0 && browserStartedAt > 0 &&
    age >= config.browserRestartIntervalMs;
  const emergency = Boolean(sample && sample.emergencyMb > 0 && sample.usedMb >= sample.emergencyMb);
  const cooling = lastMemoryRecycleAt > 0 && now - lastMemoryRecycleAt < config.browserMemoryRecycleCooldownMs;
  const memory = emergency || (!cooling && sample?.highSamples >= 3);

  // Re-evaluate the *current* sample each cycle: a short spike may be gone
  // before the next quiet period, but an overdue scheduled recycle stays due.
  if (!memory && !scheduled) return { deferredSince: null };
  const reason = memory
    ? `memory recycle ${emergency ? "emergency " : ""}${sample.usedMb}MB >= ${emergency ? sample.emergencyMb : sample.effectiveThresholdMb}MB ` +
      `(source=${sample.source} baseline=${sample.baselineMb}MB rss=${sample.processTreeRssMb}MB)`
    : `scheduled recycle after ${Math.round(age / 60000)}m`;
  const busy = isAdaptiveActiveCycle(config, adaptiveState) || isPanicActive(config, now);
  const since = deferredSince ?? monotonicMs;
  if (!emergency && busy && monotonicMs - since < MAX_RECYCLE_DEFERRAL_MS) {
    return { deferredSince: since, deferredReason: reason };
  }
  return { reason, emergency, deferredSince: null };
}

module.exports = { serviceMemoryMb, memorySample, recyclePlan };
